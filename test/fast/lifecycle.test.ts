// Sandbox lifecycle across runs: stopped on exit, reattached on resume, recreated when gone, refused without PI_SBX.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { prune, sandboxRecord } from "../../src/lifecycle.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";

const sandboxEnv = { PI_SBX: "1", PI_SBX_ADAPTER: "double" };

async function session(
	adapter: TempDirAdapter,
	options: { sessionFile?: string; env?: Record<string, string | undefined> },
	body: (h: Seam1) => Promise<void>,
) {
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: options.env ?? sandboxEnv,
		persist: true,
		sessionFile: options.sessionFile,
	});
	try {
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
	return h.sessionFile!;
}

/** Prompts once and returns everything the model was sent. */
async function modelContext(h: Seam1) {
	let sent = "";
	h.faux.setResponses([(context) => ((sent = JSON.stringify(context.messages)), fauxAssistantMessage(fauxText("ok")))]);
	await h.session.prompt("hello");
	return sent;
}

/** A sandbox-mode session that installed a tool and wrote a file, then quit. */
async function previousSession(adapter: TempDirAdapter) {
	return session(adapter, {}, async (h) => {
		const r = await h.callTool("bash", { command: "echo kept > notes && mkdir -p ../usr/local/bin && echo tool > ../usr/local/bin/mytool" });
		assert.equal(r.isError, false, r.text);
	});
}

test("quitting stops the Sandbox without destroying it", async () => {
	const adapter = createTempDirAdapter();
	await previousSession(adapter);
	assert.deepEqual(await adapter.list(), [{ id: "sbx-1", state: "stopped" }]);
});

test("resuming the session reattaches the same Sandbox, state preserved, and the log shows only the reattachment", async () => {
	const adapter = createTempDirAdapter();
	const file = await previousSession(adapter);
	await session(adapter, { sessionFile: file }, async (h) => {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /sandbox: reattached sbx-1/.test(line)), log.join("\n"));
		assert.ok(!log.some((line) => /image|checkout|contract/.test(line)), `only the reattachment is logged: ${log}`);
		assert.deepEqual(adapter.images, [adapter.images[0]], "no new image was built");
		assert.deepEqual(await adapter.list(), [{ id: "sbx-1", state: "running" }]);
		const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:sessions")] as Map<string, { optionalClis: string[] }>;
		const recorded = sandboxRecord(h.session.sessionManager.getEntries())?.optionalClis;
		assert.ok(Array.isArray(recorded), "the Contract check's optional CLIs are recorded");
		assert.deepEqual(registry.get(h.session.sessionManager.getSessionId())?.optionalClis, recorded, "and reused on reattach");
		const r = await h.callTool("bash", { command: "cat notes ../usr/local/bin/mytool" });
		assert.equal(r.text, "kept\ntool\n");
		assert.doesNotMatch(await modelContext(h), /previous state/);
	});
	assert.deepEqual(await adapter.list(), [{ id: "sbx-1", state: "stopped" }]);
});

test("the root session keeps its Sandbox alive from opening it, new or reattached, until it quits", async () => {
	const adapter = createTempDirAdapter();
	const file = await session(adapter, {}, async (h) => {
		assert.deepEqual(adapter.kept, ["sbx-1"]);
		await h.callTool("bash", { command: "true" }); // so the session file is written
	});
	assert.deepEqual(adapter.kept, [], "released on quit");
	await session(adapter, { sessionFile: file }, async () => {
		assert.deepEqual(adapter.kept, ["sbx-1"]);
	});
	assert.deepEqual(adapter.kept, []);
});

test("a Sandbox gone since the last run is replaced by a new one and the agent is told its state was lost", async () => {
	const adapter = createTempDirAdapter();
	const file = await previousSession(adapter);
	await adapter.destroy("sbx-1");
	await session(adapter, { sessionFile: file }, async (h) => {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /sbx-1.*no longer exists/.test(line)), log.join("\n"));
		assert.ok(log.some((line) => /sandbox: created sbx-2/.test(line)), log.join("\n"));
		assert.match(await modelContext(h), /previous Sandbox.*state.*lost/i);
		assert.doesNotMatch(await modelContext(h), /lost.*lost/is, "the agent is told once");
	});
	await session(adapter, { sessionFile: file }, async (h) => {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /reattached sbx-2/.test(line)), `the new Sandbox was recorded: ${log}`);
	});
});

test("a sandbox session opened without PI_SBX keeps file and shell tools, which refuse and point to pi-sbx", async () => {
	const adapter = createTempDirAdapter();
	const file = await previousSession(adapter);
	await session(adapter, { sessionFile: file, env: { PI_SBX: undefined } }, async (h) => {
		for (const [tool, args] of [
			["bash", { command: "echo host > marker" }],
			["write", { path: "marker", content: "host" }],
			["read", { path: "notes" }],
		] as const) {
			const r = await h.callTool(tool, args);
			assert.equal(r.isError, true, tool);
			assert.match(r.text, /pi-sbx --session/, tool);
		}
		const names = h.session.getAllTools().map((t) => t.name);
		for (const name of ["read", "write", "edit", "bash", "ls", "find", "grep"]) assert.ok(names.includes(name), name);
		const bash = await h.session.extensionRunner.emitUserBash({ type: "user_bash", command: "echo host > marker", excludeFromContext: false, cwd: h.cwd });
		assert.equal(bash?.result?.exitCode, 1);
		assert.match(bash?.result?.output ?? "", /pi-sbx/);
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing ran on the host");
	});
	assert.deepEqual(await adapter.list(), [{ id: "sbx-1", state: "stopped" }], "the Sandbox was not touched");
});

test("an ordinary session opened without PI_SBX stays untouched", async () => {
	const adapter = createTempDirAdapter();
	const file = await session(adapter, { env: { PI_SBX: undefined } }, async (h) => {
		await h.callTool("bash", { command: "true" });
	});
	await session(adapter, { sessionFile: file, env: { PI_SBX: undefined } }, async (h) => {
		const r = await h.callTool("bash", { command: "echo host > marker" });
		assert.equal(r.isError, false);
		assert.equal(readFileSync(join(h.cwd, "marker"), "utf8"), "host\n");
	});
});

test("prune removes only stopped Sandboxes, and skips adapters that are not available", async () => {
	const adapter = createTempDirAdapter();
	for (let i = 0; i < 3; i++) await adapter.create("img");
	await adapter.stop("sbx-1");
	await adapter.stop("sbx-3");
	const broken = createTempDirAdapter("broken");
	broken.list = async () => {
		throw new Error("daemon not running");
	};
	const lines: string[] = [];
	const failures = await prune({ double: adapter, broken }, (line) => lines.push(line));
	assert.equal(failures, 0);
	assert.deepEqual(await adapter.list(), [{ id: "sbx-2", state: "running" }]);
	assert.deepEqual(lines, ["double: removed sbx-1", "double: removed sbx-3", "broken: skipped (daemon not running)"]);
});
