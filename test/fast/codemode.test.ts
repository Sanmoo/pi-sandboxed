// Codemode in sandbox mode (#127): scripts reach the Sandbox's tools and the namespaces the user lists, nothing else.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCodemodeExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** Host-side tools registered by another extension; every call that runs is recorded in `ran`. */
function hostTools(ran: string[]) {
	return (pi: ExtensionAPI) => {
		const tool = (name: string, extra: Record<string, unknown>) =>
			pi.registerTool({
				name,
				label: name,
				description: `host tool ${name}`,
				parameters: Type.Object({ text: Type.Optional(Type.String()) }),
				async execute(_id, params) {
					ran.push(name);
					return { content: [{ type: "text" as const, text: `${name} ran with ${params.text ?? ""}` }], details: undefined };
				},
				...extra,
			});
		const notes = { name: "notes", description: "the user's notes" };
		tool("notes_read", { exposure: "codemode", namespace: notes, annotations: { readOnlyHint: true } });
		tool("notes_write", { exposure: "codemode", namespace: notes });
		tool("host_secret", { exposure: "codemode" });
		// Named like an Object.prototype key, so a plain lookup in `hostNamespaces` would find something.
		tool("proto_read", { exposure: "codemode", namespace: { name: "constructor" }, annotations: { readOnlyHint: true } });
		tool("mcp__srv__query", { exposure: "deferred", namespace: { name: "mcp__srv" } });
		tool("fetch_content", {});
	};
}

interface Options {
	/** The user's `config.json`; none when absent. */
	userConfig?: unknown;
	ui?: boolean;
	files?: Record<string, string>;
}

async function withCodemode(body: (h: Seam1, ran: string[], adapter: TempDirAdapter, sandboxId: string) => Promise<void>, options: Options = {}) {
	const config = tempDir("config");
	if (options.userConfig !== undefined) writeFileSync(join(config, "config.json"), JSON.stringify(options.userConfig));
	const ran: string[] = [];
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createCodemodeExtension(), hostTools(ran), createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config },
		ui: options.ui,
		files: options.files,
	});
	try {
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		await body(h, ran, adapter, sandbox.id);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
		assert.deepEqual(h.ui.answers, [], "every scripted answer was used");
	} finally {
		await h.dispose();
	}
}

const script = (h: Seam1, code: string) => h.callTool("codemode", { code });
const notesListed = { hostNamespaces: { notes: {} } };

test("codemode is active in sandbox mode", async () => {
	await withCodemode(async (h) => {
		assert.ok(h.session.getActiveToolNames().includes("codemode"));
	});
});

test("a script cannot call another extension's codemode tool, and can call a listed namespace's", async () => {
	await withCodemode(
		async (h, ran) => {
			const refused = await script(h, `return await tools.host_secret({ text: "x" })`);
			assert.match(refused.text, /Script failed[\s\S]*not reachable in a Sandbox session/, refused.text);
			assert.deepEqual(ran, []);
			const allowed = await script(h, `return await tools.notes_read({ text: "x" })`);
			assert.match(allowed.text, /Script completed[\s\S]*notes_read ran with x/, allowed.text);
			assert.deepEqual(ran, ["notes_read"]);
		},
		{ userConfig: notesListed },
	);
});

test("a script's bash and read run in the Sandbox, never on the host", async () => {
	await withCodemode(
		async (h, _ran, adapter, id) => {
			const r = await script(h, `await tools.bash({ command: "echo inside > made.txt" }); return await tools.read({ path: "made.txt" })`);
			assert.match(r.text, /Script completed[\s\S]*inside/, r.text);
			assert.equal(existsSync(adapter.hostPath(id, "/workspace/made.txt")), true);
			assert.equal(readFileSync(join(h.cwd, "made.txt"), "utf8"), "host copy");
		},
		{ files: { "made.txt": "host copy" } },
	);
});

test("a script cannot reach a host MCP tool, fetch_content, or an unlisted namespace", async () => {
	await withCodemode(async (h, ran) => {
		for (const name of ["mcp__srv__query", "fetch_content", "notes_read", "notes_write", "host_secret"]) {
			const r = await script(h, `return await tools.${name}({ text: "x" })`);
			assert.match(r.text, /Script failed/, `${name}: ${r.text}`);
		}
		assert.deepEqual(ran, []);
		assert.deepEqual(h.ui.prompts, []);
	});
});

test("a namespace named like an Object.prototype key is not listed by an empty hostNamespaces", async () => {
	await withCodemode(
		async (h, ran) => {
			const r = await script(h, `return await tools.proto_read({ text: "x" })`);
			assert.match(r.text, /Script failed[\s\S]*not reachable in a Sandbox session/, r.text);
			assert.deepEqual(ran, []);
		},
		{ userConfig: { hostNamespaces: {} } },
	);
});

test("a listed namespace's write tool asks the user, showing its name and arguments", async () => {
	await withCodemode(
		async (h, ran) => {
			h.ui.answers.push("Decline");
			const declined = await script(h, `return await tools.notes_write({ text: "draft\\u202e" })`);
			assert.match(declined.text, /Script failed[\s\S]*declined/, declined.text);
			assert.deepEqual(ran, []);
			assert.match(h.ui.prompts[0]!, /notes_write/);
			assert.ok(h.ui.prompts[0]!.includes('"text": "draft\\u202e"'), h.ui.prompts[0]);

			h.ui.answers.push("Approve");
			const approved = await script(h, `return await tools.notes_write({ text: "final" })`);
			assert.match(approved.text, /Script completed[\s\S]*notes_write ran with final/, approved.text);
			assert.deepEqual(ran, ["notes_write"]);
			assert.equal(h.ui.prompts.length, 2);
		},
		{ userConfig: { hostNamespaces: { notes: { writeApproval: "ask" } } } },
	);
});

test("a namespace set to never ask runs its write tools without a dialog", async () => {
	await withCodemode(
		async (h, ran) => {
			const r = await script(h, `return await tools.notes_write({ text: "x" })`);
			assert.match(r.text, /Script completed/, r.text);
			assert.deepEqual(ran, ["notes_write"]);
			assert.deepEqual(h.ui.prompts, []);
		},
		{ userConfig: { hostNamespaces: { notes: { writeApproval: "never" } } } },
	);
});

test("an unknown writeApproval warns and still asks", async () => {
	await withCodemode(
		async (h, ran) => {
			h.ui.answers.push("Decline");
			const r = await script(h, `return await tools.notes_write({ text: "x" })`);
			assert.match(r.text, /Script failed[\s\S]*declined/, r.text);
			assert.deepEqual(ran, []);
			const warnings = h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);
			assert.ok(warnings.some((w) => /writeApproval.*"Never"/.test(w)), warnings.join("\n"));
		},
		{ userConfig: { hostNamespaces: { notes: { writeApproval: "Never" } } } },
	);
});

test("without a user to approve, a write is refused and a read-only tool still runs", async () => {
	await withCodemode(
		async (h, ran) => {
			const write = await script(h, `return await tools.notes_write({ text: "x" })`);
			assert.match(write.text, /Script failed[\s\S]*approve/, write.text);
			const read = await script(h, `return await tools.notes_read({ text: "x" })`);
			assert.match(read.text, /Script completed/, read.text);
			assert.deepEqual(ran, ["notes_read"]);
		},
		{ userConfig: notesListed, ui: false },
	);
});

test("a hostNamespaces entry in the project config is ignored with a warning", async () => {
	await withCodemode(
		async (h, ran) => {
			const warnings = h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);
			assert.equal(warnings.filter((w) => /"hostNamespaces".*ignored/.test(w)).length, 1, warnings.join("\n"));
			const r = await script(h, `return await tools.notes_read({ text: "x" })`);
			assert.match(r.text, /Script failed/, r.text);
			assert.deepEqual(ran, []);
		},
		{ files: { ".pi-sbx/config.json": JSON.stringify({ ...notesListed, profiles: { p: { adapter: "double" } } }) } },
	);
});
