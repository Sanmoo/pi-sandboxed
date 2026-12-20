import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type ExtensionAPI, createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const sandboxEnv = { PI_SBX: "1", PI_SBX_ADAPTER: "double" };

async function withSandbox(
	body: (h: Seam1, adapter: TempDirAdapter, sandboxId: string) => Promise<void>,
	options: { env?: Record<string, string | undefined>; extensions?: ((pi: ExtensionAPI) => void)[] } = {},
) {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter }), ...(options.extensions ?? [])],
		env: { ...sandboxEnv, ...options.env },
	});
	try {
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		await body(h, adapter, sandbox.id);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
		assert.deepEqual(h.ui.prompts, [], "no permission prompts in sandbox mode");
	} finally {
		await h.dispose();
	}
}

function put(adapter: TempDirAdapter, id: string, path: string, content: string) {
	const file = adapter.hostPath(id, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/** A PATH with only the tools the Contract guarantees (no rg, no fd), for the fallback paths. */
function contractOnlyPath() {
	const bin = tempDir("contract-bin");
	for (const tool of ["sh", "bash", "git", "tar", "find", "grep", "cat", "rm", "mkdir"]) {
		const found = (process.env.PATH ?? "").split(":").map((d) => join(d, tool)).find(existsSync);
		if (found) symlinkSync(found, join(bin, tool));
	}
	return bin;
}

test("read, write, edit and ls work on the Sandbox, never on the host", async () => {
	await withSandbox(async (h, adapter, id) => {
		writeFileSync(join(h.cwd, "notes.txt"), "host copy\n");
		put(adapter, id, "/workspace/notes.txt", "sandbox copy\n");

		const read = await h.callTool("read", { path: "notes.txt" });
		assert.equal(read.isError, false);
		assert.match(read.text, /sandbox copy/);

		const write = await h.callTool("write", { path: "src/new.ts", content: "export const a = 1;\n" });
		assert.equal(write.isError, false, write.text);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/src/new.ts"), "utf8"), "export const a = 1;\n");
		assert.equal(existsSync(join(h.cwd, "src")), false);

		put(adapter, id, "/workspace/run.sh", "echo old\n");
		chmodSync(adapter.hostPath(id, "/workspace/run.sh"), 0o755);
		const edit = await h.callTool("edit", { path: "run.sh", edits: [{ oldText: "old", newText: "new" }] });
		assert.equal(edit.isError, false, edit.text);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/run.sh"), "utf8"), "echo new\n");
		assert.equal(statSync(adapter.hostPath(id, "/workspace/run.sh")).mode & 0o777, 0o755, "edit keeps the mode");

		const ls = await h.callTool("ls", {});
		assert.equal(ls.isError, false, ls.text);
		// Pi's docs are mirrored at their host path, which is under /workspace when this suite itself runs in a Sandbox.
		const listed = ls.text.split("\n").filter((entry) => entry !== "node_modules/");
		assert.deepEqual(listed.sort(), ["notes.txt", "run.sh", "src/"]);

		const missing = await h.callTool("read", { path: "nope.txt" });
		assert.equal(missing.isError, true);
		assert.doesNotMatch(missing.text, /Sandbox unreachable/);
	});
});

for (const [label, env] of [
	["with rg and fd", {}],
	["with only POSIX find and grep", { PATH: contractOnlyPath() }],
] as const) {
	test(`find and grep search the Sandbox ${label}`, async () => {
		await withSandbox(
			async (h, adapter, id) => {
				writeFileSync(join(h.cwd, "host.ts"), "needle on host\n");
				put(adapter, id, "/workspace/src/a.ts", "const needle = 1;\nother\n");
				put(adapter, id, "/workspace/src/deep/b.ts", "no match here\n");
				put(adapter, id, "/workspace/.env", "NEEDLE=2\n");
				put(adapter, id, "/workspace/node_modules/x/c.ts", "needle\n");

				const find = await h.callTool("find", { pattern: "*.ts" });
				assert.equal(find.isError, false, find.text);
				assert.deepEqual(find.text.split("\n").sort(), ["src/a.ts", "src/deep/b.ts"]);
				const anchored = await h.callTool("find", { pattern: "src/*.ts" });
				assert.deepEqual(anchored.text.split("\n"), ["src/a.ts"]);
				const dotfile = await h.callTool("find", { pattern: "*env" });
				assert.deepEqual(dotfile.text.split("\n"), [".env"]);

				const grep = await h.callTool("grep", { pattern: "needle" });
				assert.equal(grep.isError, false, grep.text);
				// rg skips gitignored files, but this workspace has no .gitignore, so it may search node_modules.
				assert.deepEqual(grep.text.split("\n").filter((l) => !l.startsWith("node_modules")), [
					"src/a.ts:1: const needle = 1;",
				]);
				const insensitive = await h.callTool("grep", { pattern: "needle", ignoreCase: true, context: 1 });
				assert.deepEqual(insensitive.text.split("\n").filter((l) => !l.startsWith("node_modules")).sort(), [
					".env:1: NEEDLE=2",
					"src/a.ts-2- other",
					"src/a.ts:1: const needle = 1;",
				]);
				const inFile = await h.callTool("grep", { pattern: "other", path: "src/a.ts" });
				assert.equal(inFile.text, "a.ts:2: other");
				const none = await h.callTool("grep", { pattern: "absent" });
				assert.equal(none.text, "No matches found");
			},
			{ env },
		);
	});
}

test("the user's !cmd runs in the Sandbox workspace", async () => {
	await withSandbox(async (h, adapter, id) => {
		const event = { type: "user_bash" as const, command: "echo user > marker", excludeFromContext: false, cwd: h.cwd };
		const handled = await h.session.extensionRunner.emitUserBash(event);
		assert.ok(handled?.operations, "the extension handles !cmd");
		const result = await h.session.executeBash(event.command, undefined, { operations: handled.operations });
		assert.equal(result.exitCode, 0);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/marker"), "utf8"), "user\n");
		assert.equal(existsSync(join(h.cwd, "marker")), false);
	});
});

test("every remote tool, and !cmd, fails closed when the Sandbox is unreachable", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(adapter, id, "/workspace/a.txt", "a\n");
		writeFileSync(join(h.cwd, "a.txt"), "a\n");
		await adapter.stop(id);
		const calls: [string, Record<string, unknown>][] = [
			["read", { path: "a.txt" }],
			["write", { path: "b.txt", content: "b" }],
			["edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }],
			["ls", {}],
			["find", { pattern: "*.txt" }],
			["grep", { pattern: "a" }],
		];
		for (const [name, args] of calls) {
			const result = await h.callTool(name, args as never);
			assert.equal(result.isError, true, name);
			assert.match(result.text, /Sandbox unreachable.*Nothing was run on the host/s, name);
		}
		const handled = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command: "echo host > marker",
			excludeFromContext: false,
			cwd: h.cwd,
		});
		await assert.rejects(h.session.executeBash("echo host > marker", undefined, { operations: handled?.operations }));
		assert.equal(existsSync(join(h.cwd, "b.txt")), false);
		assert.equal(existsSync(join(h.cwd, "marker")), false);
		assert.equal(readFileSync(join(h.cwd, "a.txt"), "utf8"), "a\n");
	});
});

test("the model sees the remote built-ins and allowlisted tools, not other extensions' tools", async () => {
	const other = (pi: ExtensionAPI) => {
		for (const name of ["web_search", "fetch_content", "TaskCreate", "subagent", "codemode", "tool_search", "host_shell"]) {
			pi.registerTool({ ...createBashToolDefinition("/"), name, label: name });
		}
	};
	await withSandbox(
		async (h) => {
			await h.session.prompt("hi"); // runs before_agent_start, which re-applies the list
			assert.deepEqual(h.session.getActiveToolNames().sort(), [
				"TaskCreate",
				"bash",
				"codemode",
				"edit",
				"find",
				"grep",
				"host_bash",
				"ls",
				"offer_download",
				"read",
				"request_upload",
				"subagent",
				"web_search",
				"write",
			]);
			const blocked = await h.callTool("host_shell", { command: "echo host > marker" });
			assert.equal(blocked.isError, true);
			assert.match(blocked.text, /not found/);
			assert.equal(existsSync(join(h.cwd, "marker")), false);
		},
		{ extensions: [other] },
	);
});

test("bash names a binary missing from the Sandbox, and leaves other results unchanged", async () => {
	await withSandbox(async (h) => {
		for (const command of ["no-such-tool status", "cd / && echo hi | no-such-tool status"]) {
			const missing = await h.callTool("bash", { command });
			assert.equal(missing.isError, true);
			assert.match(missing.text, /`no-such-tool` is not installed in the Sandbox/, command);
			assert.match(missing.text, /\.pi-sbx\/<environment>\/Dockerfile/, command);
		}

		for (const command of ["exit 3", "exit 127"]) {
			assert.doesNotMatch((await h.callTool("bash", { command })).text, /not installed in the Sandbox/, command);
		}
		assert.equal((await h.callTool("bash", { command: "echo fine" })).text.trim(), "fine");
	});
});

test("edit's call header never flashes as an error from a preview of the host's file", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(adapter, id, "/workspace/only-in-sandbox.txt", "echo old\n");
		const edit = h.session.getToolDefinition("edit")!;
		const bgs: string[] = [];
		const theme = { fg: (_c: string, t: string) => t, bg: (c: string, t: string) => (bgs.push(c), t), bold: (t: string) => t };
		const invalidated = Promise.withResolvers<void>();
		const context = {
			args: { path: "only-in-sandbox.txt", edits: [{ oldText: "old", newText: "new" }] },
			toolCallId: "t1", invalidate: () => invalidated.resolve(), lastComponent: undefined, state: {}, cwd: h.cwd,
			executionStarted: false, argsComplete: true, isPartial: false, expanded: false, showImages: false,
			isError: false, durationMs: undefined, outputPad: 1,
		};
		const render = () => {
			bgs.length = 0;
			(edit.renderCall!(context.args, theme as never, context as never) as { render(w: number): readonly string[] }).render(80);
			return bgs.at(-1);
		};
		render();
		await Promise.race([invalidated.promise, new Promise((r) => setTimeout(r, 300))]);
		assert.equal(render(), "toolPendingBg", "no preview from the host; the result brings the diff");
	});
});
