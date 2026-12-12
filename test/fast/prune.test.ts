// `pi-sbx prune`: the classification of a listed Sandbox from the ownership registry (ADR-0010), and the command that
// lists, confirms and destroys only what its form targets, never a Sandbox in use.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { RECORD_TYPE } from "../../src/lifecycle.ts";
import { classify, prune, type PruneOptions } from "../../src/prune.ts";
import { deleteEntry, readEntry, type RegistryEntry, updateEntry } from "../../src/registry.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

let config: string;
beforeEach(() => {
	config = tempDir("prune-config");
	process.env.PI_SBX_CONFIG_DIR = config;
});

const deadPid = spawnSync("true").pid!;

/** A session file whose Sandbox records name, in order, `sandboxIds` (of adapter `double`). */
function sessionFile(id: string, ...sandboxIds: string[]) {
	const file = join(tempDir("sessions"), `${id}.jsonl`);
	const lines = [{ type: "session", id }, ...sandboxIds.map((sandboxId) => ({ type: "custom", customType: RECORD_TYPE, data: { adapter: "double", sandboxId } }))];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
	return file;
}

function register(sandboxId: string, entry: Partial<RegistryEntry> = {}) {
	updateEntry("double", sandboxId, "/repo", (e) => Object.assign(e, entry));
}

/** An adapter with Sandboxes sbx-1..n, `stopped` of them stopped. */
async function adapterWith(n: number, stopped: string[]) {
	const adapter = createTempDirAdapter();
	for (let i = 0; i < n; i++) await adapter.create("img");
	for (const id of stopped) await adapter.stop(id);
	return adapter;
}

async function run(adapters: Record<string, TempDirAdapter>, options: PruneOptions) {
	const lines: string[] = [];
	const code = await prune(adapters, options, (line) => lines.push(line));
	return { code, lines, out: lines.join("\n") };
}

const ids = async (adapter: TempDirAdapter) => (await adapter.list()).map((s) => s.id);
const stopped = { id: "sbx-1", state: "stopped" } as const;
const entry = (e: Partial<RegistryEntry>): RegistryEntry => ({ adapter: "double", sandboxId: "sbx-1", repository: "/repo", sessions: [], lastUse: "", ...e });

test("classification: in use, Orphaned, Resumable and unknown owner", () => {
	const s1 = { id: "s1", file: sessionFile("s1", "sbx-1") };
	assert.deepEqual(classify("double", { id: "sbx-1", state: "running" }, undefined), { class: "in use", holder: "running" });
	assert.equal(classify("double", stopped, entry({ sessions: [s1], pid: process.pid })).class, "in use", "registry PID alive");
	assert.match(classify("double", stopped, entry({ sessions: [s1], pid: process.pid })).holder!, /session s1 .*PID/);
	assert.equal(classify("double", stopped, entry({ sessions: [s1], pid: deadPid })).class, "Resumable", "a dead PID holds nothing");
	assert.equal(classify("double", stopped, undefined).class, "unknown owner");
	assert.equal(classify("double", stopped, entry({ sessions: [s1] })).class, "Resumable");
	assert.equal(classify("double", stopped, entry({ sessions: [{ id: "s2" }] })).class, "Orphaned", "a session without a file");
	assert.equal(classify("double", stopped, entry({ sessions: [{ id: "s3", file: join(config, "gone.jsonl") }] })).class, "Orphaned", "its file is gone");
	const replaced = { id: "s4", file: sessionFile("s4", "sbx-1", "sbx-9") };
	assert.equal(classify("double", stopped, entry({ sessions: [replaced] })).class, "Orphaned", "its latest record names another Sandbox");
	assert.equal(classify("other", stopped, entry({ adapter: "other", sessions: [s1] })).class, "Orphaned", "a record of another adapter");
	const deleted = { id: "s5", file: sessionFile("s5", "sbx-1") };
	rmSync(deleted.file);
	assert.equal(classify("double", stopped, entry({ sessions: [deleted, s1] })).class, "Resumable", "two sessions, one deleted");
	assert.equal(classify("double", stopped, entry({ sessions: [deleted, { id: "s2" }] })).class, "Orphaned");
	const corrupt = { id: "s6", file: sessionFile("s6", "sbx-9") };
	writeFileSync(corrupt.file, "{ not json");
	assert.equal(classify("double", stopped, entry({ sessions: [corrupt] })).class, "Resumable", "an unreadable session file keeps it");
});

/** sbx-1 Orphaned, sbx-2 Resumable (uncommitted), sbx-3 unknown owner, sbx-4 in use (stopped, live PID), sbx-5 running. */
async function fixture() {
	const adapter = await adapterWith(5, ["sbx-1", "sbx-2", "sbx-3", "sbx-4"]);
	register("sbx-1", { sessions: [{ id: "gone" }] });
	register("sbx-2", { sessions: [{ id: "s2", file: sessionFile("s2", "sbx-2") }], uncommitted: true });
	register("sbx-4", { sessions: [{ id: "s4", file: sessionFile("s4", "sbx-4") }], pid: process.pid });
	return adapter;
}

test("prune removes only Orphaned Sandboxes, listing them grouped by repository", async () => {
	const adapter = await fixture();
	const { code, lines } = await run({ double: adapter }, { yes: true });
	assert.equal(code, 0);
	assert.deepEqual(await ids(adapter), ["sbx-2", "sbx-3", "sbx-4", "sbx-5"]);
	assert.equal(lines[0], "/repo");
	assert.match(lines[1], /^ {2}double sbx-1 · Orphaned · session gone · last use /);
	assert.equal(lines.at(-1), "double: sbx-1: removed");
	assert.equal(readEntry("double", "sbx-1"), undefined, "its registry entry is deleted");
});

test("prune --all also removes Resumable and unknown-owner Sandboxes, never one in use", async () => {
	const adapter = await fixture();
	const { code, out } = await run({ double: adapter }, { all: true, yes: true });
	assert.equal(code, 0);
	assert.deepEqual(await ids(adapter), ["sbx-4", "sbx-5"]);
	assert.match(out, /double sbx-2 · Resumable · session s2 · .* · uncommitted changes at the last turn/);
	assert.match(out, /\(repository unknown\)\n {2}double sbx-3 · unknown owner$/m);
});

test("prune <id> removes exactly those; an id in use is refused naming its session, an unknown id is an error", async () => {
	const adapter = await fixture();
	let r = await run({ double: adapter }, { ids: ["sbx-2", "sbx-4"], yes: true });
	assert.equal(r.code, 1);
	assert.match(r.out, /sbx-4: in use by session s4 \(pi PID \d+\), not removed/);
	r = await run({ double: adapter }, { ids: ["sbx-5"], yes: true });
	assert.match(r.out, /sbx-5: in use by running/);
	r = await run({ double: adapter }, { ids: ["nope"], yes: true });
	assert.equal(r.code, 1);
	assert.match(r.out, /nope: no such Sandbox/);
	assert.deepEqual(await ids(adapter), ["sbx-1", "sbx-2", "sbx-3", "sbx-4", "sbx-5"], "nothing destroyed");
	r = await run({ double: adapter }, { ids: ["sbx-2"], yes: true });
	assert.equal(r.code, 0);
	assert.deepEqual(await ids(adapter), ["sbx-1", "sbx-3", "sbx-4", "sbx-5"]);
});

test("a declined confirmation destroys nothing; a confirmed one does", async () => {
	const adapter = await fixture();
	const questions: string[] = [];
	let r = await run({ double: adapter }, { all: true, confirm: async (q) => (questions.push(q), false) });
	assert.equal(r.code, 0);
	assert.deepEqual(questions, ["Remove these 3 Sandboxes? [y/N] "]);
	assert.equal((await ids(adapter)).length, 5);
	r = await run({ double: adapter }, { confirm: async () => true });
	assert.deepEqual(await ids(adapter), ["sbx-2", "sbx-3", "sbx-4", "sbx-5"]);
});

test("without a terminal and without --yes the list is printed, nothing removed, and the exit is non-zero", async () => {
	const adapter = await fixture();
	const r = await run({ double: adapter }, {});
	assert.equal(r.code, 1);
	assert.match(r.out, /double sbx-1 · Orphaned/);
	assert.match(r.out, /--yes/);
	assert.equal((await ids(adapter)).length, 5);
});

test("nothing to remove: no question, exit 0", async () => {
	const adapter = await adapterWith(1, []);
	const r = await run({ double: adapter }, { all: true, confirm: async () => assert.fail("asked") });
	assert.deepEqual(r, { code: 0, lines: ["Nothing to remove."], out: "Nothing to remove." });
});

test("a Sandbox taken into use while confirming is skipped with a warning", async () => {
	const adapter = await fixture();
	const r = await run({ double: adapter }, { confirm: async () => (register("sbx-1", { pid: process.pid }), true) });
	assert.equal(r.code, 0);
	assert.match(r.lines.at(-1)!, /^double: sbx-1: skipped, now in use by session gone \(pi PID \d+\)$/);
	assert.ok((await ids(adapter)).includes("sbx-1"));
});

test("a Sandbox started while confirming is skipped too", async () => {
	const adapter = await fixture();
	const r = await run({ double: adapter }, { confirm: async () => (await adapter.resume("sbx-1"), true) });
	assert.match(r.lines.at(-1)!, /sbx-1: skipped, now in use by running/);
	assert.ok((await ids(adapter)).includes("sbx-1"));
});

test("the list shows a Cost estimate, leaving out a failing lookup; a removal failure exits non-zero", async () => {
	const adapter = await adapterWith(2, ["sbx-1", "sbx-2"]);
	adapter.costEstimate = async (id) => (id === "sbx-1" ? 0.123 : Promise.reject(new Error("denied")));
	adapter.destroy = async () => {
		throw new Error("boom");
	};
	const r = await run({ double: adapter }, { all: true, yes: true });
	assert.equal(r.code, 1);
	assert.match(r.out, /double sbx-1 · unknown owner · ~\$0\.12$/m);
	assert.match(r.out, /double sbx-2 · unknown owner$/m);
	assert.match(r.out, /sbx-1: failed to remove: boom/);
});

test("registry entries of Sandboxes their adapter no longer lists are deleted, unless its listing failed", async () => {
	const adapter = await adapterWith(1, []);
	register("sbx-7", { sessions: [{ id: "s" }] });
	updateEntry("broken", "sbx-8", "/repo", () => {});
	const broken = createTempDirAdapter("broken");
	broken.list = async () => {
		throw new Error("daemon not running");
	};
	await sleep(2); // the entries predate the listing
	const r = await run({ double: adapter, broken }, { all: true, yes: true });
	assert.equal(r.lines[0], "broken: skipped (daemon not running)");
	assert.equal(readEntry("double", "sbx-7"), undefined);
	assert.ok(readEntry("broken", "sbx-8"), "kept: its adapter could not list");
});

test("a named adapter that cannot list is an error and nothing is removed, on the others either", async () => {
	const adapter = await fixture();
	const broken = createTempDirAdapter("broken");
	broken.list = async () => {
		throw new Error("daemon not running");
	};
	const r = await run({ double: adapter, broken }, { named: true, all: true, yes: true });
	assert.equal(r.code, 1);
	assert.equal(r.out, "broken: cannot list (daemon not running), nothing removed");
	assert.deepEqual(await ids(adapter), ["sbx-1", "sbx-2", "sbx-3", "sbx-4", "sbx-5"]);
});

test("the registry cleanup keeps an unlisted entry held by a live pi or written since the listing", async () => {
	const adapter = await adapterWith(1, ["sbx-1"]);
	register("sbx-7", { pid: process.pid });
	register("sbx-8");
	await sleep(2);
	await run({ double: adapter }, { all: true, confirm: async () => (register("sbx-8"), false) });
	assert.ok(readEntry("double", "sbx-7"), "held");
	assert.ok(readEntry("double", "sbx-8"), "written while confirming");
});

test("quitting releases only its own hold, and a lost entry comes back whole on the next write", async () => {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: config } });
	register("sbx-1", { pid: process.ppid }); // another pi took it meanwhile
	await h.dispose();
	assert.equal(readEntry("double", "sbx-1")?.pid, process.ppid);
	const again = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: config } });
	deleteEntry("double", "sbx-2");
	await again.dispose();
	assert.equal(readEntry("double", "sbx-2"), undefined, "quitting does not create an ownerless entry");
});

test("a session registers its Sandbox; once it quits the Sandbox is Resumable, and Orphaned after --recreate", async () => {
	const adapter = createTempDirAdapter();
	const env = { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: config };
	let file = "";
	{
		const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env, persist: true });
		h.faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
		await h.session.prompt("hello"); // writes the session file
		const e = readEntry("double", "sbx-1")!;
		assert.equal(e.pid, process.pid);
		assert.deepEqual(e.sessions, [{ id: h.session.sessionManager.getSessionId(), file: h.sessionFile }]);
		assert.equal(e.repository, h.cwd);
		file = h.sessionFile!;
		await h.dispose();
	}
	assert.equal(readEntry("double", "sbx-1")?.pid, undefined, "released on quit");
	assert.equal((await run({ double: adapter }, { yes: true })).out, "Nothing to remove.", "Resumable");
	{
		const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { ...env, PI_SBX_RECREATE: "1" }, sessionFile: file });
		await h.dispose();
	}
	assert.ok(existsSync(file));
	const r = await run({ double: adapter }, { yes: true });
	assert.match(r.out, /double sbx-1 · Orphaned/);
	assert.deepEqual(await ids(adapter), ["sbx-2"]);
});
