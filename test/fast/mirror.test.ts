// Host paths the prompt names (loaded skills, Pi's docs) are mirrored into the Sandbox, so they work there.
import assert from "node:assert/strict";
import { lstatSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getDocsPath, getExamplesPath, getReadmePath } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { skillsHome, writeSkill } from "../helpers/skills.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** Records the Sandbox directories every `send` extracts into. */
function countSends(adapter: TempDirAdapter): string[] {
	const destinations: string[] = [];
	const send = adapter.send.bind(adapter);
	adapter.send = (id, tar, destination) => (destinations.push(destination), send(id, tar, destination));
	return destinations;
}

let adapters = 0;

/**
 * Runs `body` in a sandbox session with HOME at `home`. Each run gets its own adapter name: mirrors are remembered
 * per adapter and Sandbox id for the whole process, and every double numbers its Sandboxes from sbx-1.
 */
async function withSkills(
	home: string,
	body: (h: Seam1, adapter: TempDirAdapter, sandboxId: string) => Promise<void>,
	{ prepare, files }: { prepare?: (adapter: TempDirAdapter) => void; files?: Record<string, string> } = {},
) {
	const name = `double${++adapters}`;
	const adapter = createTempDirAdapter(name);
	prepare?.(adapter);
	const h = await startSeam1({
		extensions: [createExtension({ [name]: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: name, HOME: home },
		files,
	});
	try {
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		await body(h, adapter, sandbox.id);
	} finally {
		await h.dispose();
	}
}

test("loaded skills are readable in the Sandbox at their host paths, symlinked skill dirs included", async () => {
	const { home, skills } = skillsHome();
	const plain = writeSkill(skills, "plain");
	const linked = join(skills, "linked");
	symlinkSync(writeSkill(tempDir("elsewhere"), "linked"), linked);
	await withSkills(home, async (h, adapter, id) => {
		const read = await h.callTool("read", { path: join(plain, "SKILL.md") });
		assert.equal(read.isError, false, read.text);
		assert.match(read.text, /# plain/);
		const viaLink = await h.callTool("read", { path: join(linked, "SKILL.md") });
		assert.equal(viaLink.isError, false, viaLink.text);
		assert.match(viaLink.text, /# linked/);
		assert.ok(lstatSync(adapter.hostPath(id, linked)).isDirectory(), "the symlink is copied as the directory it points to");
		const script = await h.callTool("bash", { command: `bash ${join(linked, "scripts", "run.sh")}` });
		assert.equal(script.text.trim(), "ran linked");
	});
});

test("skills are sent once per Sandbox, all in one send: later runs do not resend them", async () => {
	const { home, skills } = skillsHome();
	const plain = writeSkill(skills, "plain");
	writeSkill(skills, "other");
	await withSkills(home, async (h, adapter) => {
		const sends = countSends(adapter);
		await h.callTool("read", { path: join(plain, "SKILL.md") });
		await h.callTool("read", { path: join(plain, "SKILL.md") });
		assert.deepEqual(sends, ["/"]);
	});
});

test("a skill that cannot be mirrored warns once and leaves the Sandbox usable", async () => {
	const { home, skills } = skillsHome();
	const broken = writeSkill(skills, "broken");
	symlinkSync(join(broken, "missing"), join(broken, "dangling"));
	await withSkills(home, async (h, adapter) => {
		const first = await h.callTool("bash", { command: "echo ok" });
		assert.equal(first.text.trim(), "ok");
		await h.callTool("bash", { command: "true" });
		const warnings = h.ui.notifications.filter((n) => n.type === "warning" && /skill/i.test(n.message));
		assert.equal(warnings.length, 1, h.ui.notifications.map((n) => n.message).join("\n"));
		assert.match(warnings[0]!.message, new RegExp(broken));
		assert.equal(h.ui.statuses.get("pi-sbx"), `sbx · ${adapter.name} · running`);
	});
});

test("Pi's docs are readable in the Sandbox at the paths the prompt's <docs> section names", async () => {
	const { home } = skillsHome();
	await withSkills(home, async (h) => {
		assert.match(h.session.systemPrompt, new RegExp(getDocsPath()), "the default prompt names the docs");
		for (const path of [getReadmePath(), join(getDocsPath(), "extensions.md"), join(getExamplesPath(), "README.md")]) {
			const read = await h.callTool("read", { path });
			assert.equal(read.isError, false, `${path}: ${read.text}`);
		}
	});
});

test("skills and Pi's docs go into the Sandbox together in a single send", async () => {
	const { home, skills } = skillsHome();
	const plain = writeSkill(skills, "plain");
	await withSkills(home, async (h, adapter) => {
		const sends = countSends(adapter);
		await h.callTool("read", { path: join(plain, "SKILL.md") });
		await h.callTool("read", { path: getReadmePath() });
		assert.deepEqual(sends, ["/"]);
	});
});

test("a failed copy of Pi's docs warns and leaves the Sandbox usable", async () => {
	const { home } = skillsHome();
	const refuse = (adapter: TempDirAdapter) => (adapter.send = () => Promise.reject(new Error("upload refused")));
	await withSkills(
		home,
		async (h, adapter) => {
			const first = await h.callTool("bash", { command: "echo ok" });
			assert.equal(first.text.trim(), "ok");
			const warnings = h.ui.notifications.filter((n) => n.type === "warning" && n.message.includes(getDocsPath()));
			assert.equal(warnings.length, 1, h.ui.notifications.map((n) => n.message).join("\n"));
			assert.match(warnings[0]!.message, /upload refused/);
			assert.equal(h.ui.statuses.get("pi-sbx"), `sbx · ${adapter.name} · running`);
		},
		{ prepare: refuse },
	);
});

test("a custom system prompt without <docs> does not send Pi's docs", async () => {
	const { home } = skillsHome();
	let sends: string[] = [];
	await withSkills(
		home,
		async (h) => {
			assert.doesNotMatch(h.session.systemPrompt, new RegExp(getDocsPath()));
			await h.callTool("bash", { command: "true" });
			assert.deepEqual(sends, []);
		},
		{ prepare: (adapter) => (sends = countSends(adapter)), files: { ".pi/SYSTEM.md": "You are a custom agent." } },
	);
});
