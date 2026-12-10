// `pi-sbx prune` deletes the lambda-microvm adapter's Unused images (#87), driven over the real adapter on the in-memory
// AWS double: what it lists and asks, its exit code, and which images and versions the double has left.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import type { SandboxAdapter } from "../../src/adapter.ts";
import { createLambdaMicrovmAdapter } from "../../src/adapters/lambda-microvm.ts";
import type { LambdaMicrovmConfig } from "../../src/config.ts";
import { prune, type PruneOptions } from "../../src/prune.ts";
import { updateEntry } from "../../src/registry.ts";
import { lambdaMicrovmsMemoryDouble } from "../helpers/lambda-microvms-memory.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LambdaMicrovmConfig = {
	region: "us-east-1",
	bucket: "pi-sbx-123456789012-us-east-1",
	buildRoleArn: "arn:aws:iam::123456789012:role/pi-sbx-microvm-build",
};

beforeEach(() => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("lm-prune-config");
});

function setup(options?: Parameters<typeof lambdaMicrovmsMemoryDouble>[0]) {
	const double = lambdaMicrovmsMemoryDouble(options);
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const dir = tempDir("lm-env");
	writeFileSync(join(dir, "Dockerfile"), "FROM alpine:3.22\n");
	/** Builds image `pi-sbx-<key>` (a new version with `rebuild`). */
	const build = (key: string, rebuild = false) => adapter.ensureImage({ dir }, key, () => {}, { rebuild });
	/** A MicroVM of image `pi-sbx-<key>`, suspended unless `running`. */
	const microvm = async (key: string, running = false) => {
		const id = await adapter.create(await build(key));
		if (!running) await adapter.stop(id);
		return id;
	};
	/** Each image left, with its versions. */
	const left = () => Object.fromEntries([...double.images.values()].map((i) => [i.name, i.versions.map((v) => v.version)]));
	/** Sets the state of version `version` of image `pi-sbx-<key>`. */
	const versionState = (key: string, version: string, state: string) => {
		double.images.get(`pi-sbx-${key}`)!.versions.find((v) => v.version === version)!.state = state;
	};
	return { double, adapter, build, microvm, left, versionState };
}

/** Makes `id` an Orphaned Sandbox: its only session is gone. */
const orphan = (id: string) => updateEntry("lambda-microvm", id, "/repo", (e) => Object.assign(e, { sessions: [{ id: "gone" }] }));

async function run(adapter: SandboxAdapter, options: PruneOptions) {
	const lines: string[] = [];
	const code = await prune({ "lambda-microvm": adapter }, options, (line) => lines.push(line));
	return { code, lines, out: lines.join("\n") };
}

test("prune deletes an image no MicroVM uses, listed in its own block, and keeps images a running or a suspended MicroVM uses", async () => {
	const { adapter, build, microvm, left } = setup();
	await build("a");
	await microvm("b", true);
	await microvm("c"); // suspended, unknown owner: not removed by plain prune
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 0);
	assert.match(r.out, /^Unused images\n {2}lambda-microvm pi-sbx-a · built .+$/m);
	assert.doesNotMatch(r.out, /pi-sbx-[bc]/);
	assert.equal(r.lines.at(-1), "lambda-microvm: pi-sbx-a: deleted");
	assert.deepEqual(left(), { "pi-sbx-b": ["1.0"], "pi-sbx-c": ["1.0"] });
});

test("prune deletes older versions no MicroVM uses, failed ones included, keeping the latest active, a used and a building one", async () => {
	const { adapter, build, microvm, left, versionState } = setup();
	await microvm("a"); // on 1.0
	for (let i = 0; i < 4; i++) await build("a", true);
	versionState("a", "4.0", "FAILED");
	versionState("a", "5.0", "IN_PROGRESS"); // the latest active is now 3.0
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 0);
	assert.match(r.out, /^ {2}lambda-microvm pi-sbx-a version 2\.0 · built /m);
	assert.match(r.out, /lambda-microvm: pi-sbx-a version 4\.0: deleted/);
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0", "3.0", "5.0"] });
});

test("an image whose only Sandbox prune removes goes in the same run, under one confirmation", async () => {
	const { adapter, microvm, left } = setup();
	const id = await microvm("a");
	orphan(id);
	const questions: string[] = [];
	const r = await run(adapter, { confirm: async (q) => (questions.push(q), true) });
	assert.equal(r.code, 0);
	assert.deepEqual(questions, ["Remove this Sandbox and this Unused image? [y/N] "]);
	assert.deepEqual(r.lines.slice(-2), [`lambda-microvm: ${id}: removed`, "lambda-microvm: pi-sbx-a: deleted"]);
	assert.deepEqual(left(), {});
});

test("an image whose Sandbox fails to be removed is kept, and the exit is non-zero", async () => {
	const { adapter, microvm, left } = setup();
	orphan(await microvm("a"));
	adapter.destroy = async () => {
		throw new Error("boom");
	};
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 1);
	assert.equal(r.lines.at(-1), "lambda-microvm: pi-sbx-a: skipped, in use");
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0"] });
});

test("an image taken into use while confirming is not deleted", async () => {
	const { adapter, build, left } = setup();
	const image = await build("a");
	const r = await run(adapter, { confirm: async () => (await adapter.create(image), true) });
	assert.equal(r.code, 0);
	assert.equal(r.lines.at(-1), "lambda-microvm: pi-sbx-a: skipped, in use");
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0"] });
});

test("prune <id> deletes no image", async () => {
	const { adapter, build, microvm, left } = setup();
	await build("a");
	const id = await microvm("b");
	const r = await run(adapter, { ids: [id], yes: true });
	assert.equal(r.code, 0);
	assert.doesNotMatch(r.out, /Unused images/);
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0"], "pi-sbx-b": ["1.0"] });
});

test("a declined confirmation, or no terminal without --yes, deletes no image; with none to delete there is nothing to remove", async () => {
	const { adapter, build, microvm, left } = setup();
	await build("a");
	await build("b");
	const questions: string[] = [];
	let r = await run(adapter, { confirm: async (q) => (questions.push(q), false) });
	assert.equal(r.code, 0);
	assert.deepEqual(questions, ["Remove these 2 Unused images? [y/N] "]);
	r = await run(adapter, {});
	assert.equal(r.code, 1);
	assert.match(r.out, /--yes/);
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0"], "pi-sbx-b": ["1.0"] });
	await run(adapter, { yes: true });
	await microvm("c", true);
	r = await run(adapter, { all: true, yes: true });
	assert.deepEqual(r.lines, ["Nothing to remove."]);
});

test("without lambda:DeleteMicrovmImageVersion a version is skipped naming the permission and setup, the rest still goes, and the exit is non-zero", async () => {
	const { adapter, build, microvm, left } = setup({ imageVersionDeleteDenied: true });
	await microvm("a");
	await build("a", true);
	await build("a", true); // 2.0 is an unused older version
	await build("b");
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 1);
	assert.match(r.out, /^lambda-microvm: pi-sbx-a version 2\.0: failed to delete: .*lambda:DeleteMicrovmImageVersion.*pi-sbx lambda-microvm-setup/m);
	assert.match(r.out, /lambda-microvm: pi-sbx-b: deleted/);
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0", "2.0", "3.0"] });
});

test("without lambda:ListMicrovmImageVersions the images are skipped naming the permission and setup, the Sandboxes still go, and the exit is non-zero", async () => {
	const { adapter, microvm, left } = setup({ imageVersionListDenied: true });
	const id = await microvm("a");
	orphan(id);
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 1);
	assert.match(r.out, /^lambda-microvm: Unused images skipped \(.*lambda:ListMicrovmImageVersions.*pi-sbx lambda-microvm-setup\)$/m);
	assert.equal(r.lines.at(-1), `lambda-microvm: ${id}: removed`);
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0"] });
});

test("a version shown alone is deleted when its whole image has become unused since", async () => {
	const { adapter, build, microvm, left } = setup();
	const id = await microvm("a", true);
	await build("a", true);
	await build("a", true); // 2.0 is an unused older version
	const r = await run(adapter, { confirm: async () => (await adapter.destroy(id), true) });
	assert.equal(r.code, 0);
	assert.equal(r.lines.at(-1), "lambda-microvm: pi-sbx-a version 2.0: deleted");
	assert.deepEqual(left(), { "pi-sbx-a": ["1.0", "3.0"] });
});
