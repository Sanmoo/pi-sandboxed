// `pi-sbx prune` on the lizard adapter (#113): its Orphaned Sandboxes and its Unused images, the snapshots no Sandbox
// of it was restored from, driven over the real adapter on the in-memory double of the Lizard API client.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import type { SandboxAdapter } from "../../src/adapter.ts";
import { createLizardAdapter } from "../../src/adapters/lizard.ts";
import type { LizardConfig } from "../../src/config.ts";
import { prune, type PruneOptions } from "../../src/prune.ts";
import { updateEntry } from "../../src/registry.ts";
import { lizardMemoryDouble } from "../helpers/lizard-memory.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LizardConfig = { projectId: "proj-1", region: "us-east-1" };
process.env.LIZARD_API_KEY = "liz_test";

beforeEach(() => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("lizard-prune-config");
});

function setup() {
	const double = lizardMemoryDouble();
	const adapter = () => createLizardAdapter({ config: () => CONFIG, client: double.client, pollMs: 5 });
	const dir = tempDir("lizard-env");
	writeFileSync(join(dir, "Dockerfile"), "FROM alpine:3.22\n");
	/** Builds snapshot `pi-sbx-<key>-us-east-1`; resolves to its id. */
	const build = (key: string) => adapter().ensureImage({ dir }, key, () => {});
	/** A Sandbox restored from `image`, paused unless `running`, held by a live session of another process. */
	const sandbox = async (image: string, running = false) => {
		const created = adapter();
		const id = await created.create(image);
		if (!running) await created.stop(id);
		updateEntry("lizard", id, "/repo", (e) => Object.assign(e, { pid: process.pid }));
		return id;
	};
	/** The names of the snapshots left. */
	const left = () => [...double.snapshots.values()].map((s) => s.name).sort();
	return { double, adapter, build, sandbox, left };
}

/** Makes `id` an Orphaned Sandbox: its only session is gone. */
const orphan = (id: string) => updateEntry("lizard", id, "/repo", (e) => Object.assign(e, { pid: undefined, sessions: [{ id: "gone" }] }));

async function run(adapter: SandboxAdapter, options: PruneOptions) {
	const lines: string[] = [];
	const code = await prune({ lizard: adapter }, options, (line) => lines.push(line));
	return { code, lines, out: lines.join("\n") };
}

test("prune deletes the snapshots no Sandbox uses, with name and date, and keeps those of a running or a paused Sandbox and others' snapshots", async () => {
	const { double, adapter, build, sandbox, left } = setup();
	await build("a");
	await sandbox(await build("b"), true);
	await sandbox(await build("c")); // paused
	double.snapshots.set("snap-theirs", { id: "snap-theirs", name: "someone-elses", region: "us-east-1", status: "ready", createdAt: Date.now() });
	const r = await run(adapter(), { yes: true });
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /^Unused images\n {2}lizard pi-sbx-a-us-east-1 · built .+$/m);
	assert.doesNotMatch(r.out, /pi-sbx-[bc]|someone-elses/);
	assert.equal(r.lines.at(-1), "lizard: pi-sbx-a-us-east-1: deleted");
	assert.deepEqual(left(), ["pi-sbx-b-us-east-1", "pi-sbx-c-us-east-1", "someone-elses"]);
});

test("an Orphaned Sandbox is destroyed, and its snapshot goes in the same run, under one confirmation", async () => {
	const { double, adapter, build, sandbox, left } = setup();
	const id = await sandbox(await build("a"));
	orphan(id);
	const questions: string[] = [];
	const r = await run(adapter(), { confirm: async (q) => (questions.push(q), true) });
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, new RegExp(`lizard ${id} · Orphaned`));
	assert.deepEqual(questions, ["Remove this Sandbox and this Unused image? [y/N] "]);
	assert.deepEqual(r.lines.slice(-2), [`lizard: ${id}: removed`, "lizard: pi-sbx-a-us-east-1: deleted"]);
	assert.equal(double.sandboxes.get(id)!.status, "deleted");
	assert.deepEqual(left(), []);
});

test("--no-images removes the Sandboxes and keeps every snapshot, even one only they used", async () => {
	const { double, adapter, build, sandbox, left } = setup();
	await build("a");
	const id = await sandbox(await build("b"));
	orphan(id);
	const r = await run(adapter(), { all: true, noImages: true, yes: true });
	assert.equal(r.code, 0, r.out);
	assert.doesNotMatch(r.out, /Unused images/);
	assert.equal(double.sandboxes.get(id)!.status, "deleted");
	assert.deepEqual(left(), ["pi-sbx-a-us-east-1", "pi-sbx-b-us-east-1"]);
});

test("a snapshot taken into use while confirming is not deleted", async () => {
	const { adapter, build, sandbox, left } = setup();
	const image = await build("a");
	const r = await run(adapter(), { confirm: async () => (await sandbox(image), true) });
	assert.equal(r.code, 0, r.out);
	assert.equal(r.lines.at(-1), "lizard: pi-sbx-a-us-east-1: skipped, in use");
	assert.deepEqual(left(), ["pi-sbx-a-us-east-1"]);
});

test("a snapshot still being taken is not an Unused image", async () => {
	const { double, adapter, build } = setup();
	double.snapshots.get(await build("a"))!.status = "warming";
	const r = await run(adapter(), { yes: true });
	assert.deepEqual(r.lines, ["Nothing to remove."]);
});
