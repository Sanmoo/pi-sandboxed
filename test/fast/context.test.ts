import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type FauxResponseStep, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** A config dir holding APPEND_SYSTEM.md. */
function configWithAppend(text: string) {
	const dir = tempDir("config");
	writeFileSync(join(dir, "APPEND_SYSTEM.md"), text);
	return dir;
}

/**
 * A bin dir holding only `tools` (symlinks to the host's) plus `stubs` (empty executables, so detecting an
 * optional CLI does not need it installed on the host), so the double's Sandbox sees exactly those.
 */
function binWith(tools: string[], stubs: string[] = []) {
	const dir = tempDir("bin");
	for (const tool of tools) {
		const target = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
		symlinkSync(target, join(dir, tool));
	}
	for (const stub of stubs) writeFileSync(join(dir, stub), "#!/bin/sh\n", { mode: 0o755 });
	return dir;
}

/** Prompts once and returns the system prompt the model received. */
async function systemPrompt(h: Seam1) {
	let seen: string | undefined;
	h.faux.setResponses([
		((context) => {
			// The prompt reaches the model as system messages: base content plus named sections.
			seen = context.messages
				.flatMap((m) => (m.role === "system" ? [typeof m.content === "string" ? m.content : "", ...Object.values(m.sections ?? {})] : []))
				.join("\n");
			return fauxAssistantMessage(fauxText("done"));
		}) satisfies FauxResponseStep,
	]);
	await h.session.prompt("hello");
	assert.ok(seen !== undefined, "the model received a system prompt");
	return seen;
}

const APPENDED = "Always answer in haiku (from APPEND_SYSTEM.md).";

test("sandbox mode: the context block names the Sandbox, adapter, detected optional CLIs, commit rule, fetch rule and APPEND_SYSTEM.md", async () => {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: {
			PI_SBX: "1",
			PI_SBX_ADAPTER: "double",
			PI_SBX_CONFIG_DIR: configWithAppend(APPENDED),
			PATH: binWith(["sh", "bash", "git", "tar", "find", "grep"], ["rg"]),
		},
	});
	try {
		const prompt = await systemPrompt(h);
		const block = prompt.match(/<sandbox>\n([\s\S]*?)\n<\/sandbox>/)?.[1];
		assert.ok(block, `sandbox block in:\n${prompt}`);
		assert.match(block, /\/workspace/);
		assert.match(block, /adapter[^\n]*double/i);
		assert.match(block, /optional CLIs[^\n]*: rg\.?$/im, "exactly the detected optional CLIs");
		for (const cli of ["fd", "docker", "gh", "codegraph"]) assert.doesNotMatch(block, new RegExp(`\\b${cli}\\b`));
		assert.match(block, /commit/i);
		assert.match(block, /origin\/\*[^\n]*git fetch origin/, "remote-tracking refs are absent until a fetch");
		assert.ok(block.includes(APPENDED), "APPEND_SYSTEM.md content");

		const active = new Set(h.session.getActiveToolNames());
		const inactive = h.session.getAllTools().map((t) => t.name).filter((name) => !active.has(name));
		assert.ok(inactive.length > 0, "the session has inactive tools to check against");
		for (const name of inactive) assert.doesNotMatch(block, new RegExp(`\\b${name}\\b`), `inactive tool ${name} mentioned`);
	} finally {
		await h.dispose();
	}
});

test("ordinary sessions get no context block and no APPEND_SYSTEM.md", async () => {
	const h = await startSeam1({
		extensions: [createExtension({ double: createTempDirAdapter() })],
		env: { PI_SBX: undefined, PI_SBX_CONFIG_DIR: configWithAppend(APPENDED) },
	});
	try {
		const prompt = await systemPrompt(h);
		assert.doesNotMatch(prompt, /<sandbox>/);
		assert.ok(!prompt.includes(APPENDED));
	} finally {
		await h.dispose();
	}
});
