import assert from "node:assert/strict";
import { test } from "node:test";
import type { SandboxEnvironment } from "../../src/adapter.ts";
import { BUILTIN_DOCKERD_ENVIRONMENT, BUILTIN_ENVIRONMENT } from "../../src/environment.ts";
import { openSandbox } from "../../src/setup.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";

/** A double adapter whose builds stay running until the test settles them, one entry of `builds` each. */
function gated() {
	const adapter = createTempDirAdapter();
	const builds: { rebuild: boolean; finish: () => void; fail: (error: Error) => void }[] = [];
	const ensureImage = adapter.ensureImage;
	adapter.ensureImage = async (environment, key, log, options) => {
		await new Promise<void>((finish, fail) => builds.push({ rebuild: !!options?.rebuild, finish, fail }));
		return ensureImage(environment, key, log, options);
	};
	const open = (environment: SandboxEnvironment = BUILTIN_ENVIRONMENT) => {
		const log: string[] = [];
		const result = openSandbox({ adapterName: "double", adapter, environment, source: "built-in" }, (line) => log.push(line));
		return { log, result };
	};
	return { adapter, builds, open };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const waiting = (log: string[]) => log.filter((line) => /image: .*waiting/.test(line)).length;
const built = (log: string[]) => log.some((line) => line.includes("image: building "));

test("simultaneous opens of the same image share one build, logged by whoever started it", async () => {
	const { adapter, builds, open } = gated();
	const opens = [open(), open(), open()];
	assert.equal(builds.length, 1);
	builds[0].finish();

	const ids = (await Promise.all(opens.map((o) => o.result))).map((o) => o.id);
	assert.equal(new Set(ids).size, 3);
	assert.equal((await adapter.list()).length, 3);
	assert.equal(adapter.images.length, 1);
	assert.deepEqual(opens.map((o) => built(o.log)), [true, false, false]);
	assert.deepEqual(opens.map((o) => waiting(o.log)), [0, 1, 1]);
});

test("simultaneous opens of different images build at the same time", async () => {
	const { adapter, builds, open } = gated();
	const opens = [open(), open(BUILTIN_DOCKERD_ENVIRONMENT)];
	assert.equal(builds.length, 2);
	for (const build of builds) build.finish();

	await Promise.all(opens.map((o) => o.result));
	assert.equal(adapter.images.length, 2);
});

test("a failed build fails every open waiting for it with its cause, and the next open builds again", async () => {
	const { adapter, builds, open } = gated();
	const failed = [open(), open()].map((o) => assert.rejects(o.result, /build broke/));
	builds[0].fail(new Error("build broke"));
	await Promise.all(failed);
	assert.deepEqual(await adapter.list(), []);

	const third = open();
	assert.equal(builds.length, 2);
	builds[1].finish();
	await third.result;
});

test("a --rebuild waits for a common build in progress, even a failing one, and then builds its own", async () => {
	const { builds, open } = gated();
	const common = assert.rejects(open().result, /build broke/);
	process.env.PI_SBX_REBUILD = "1";
	const rebuilds = [open(), open()];
	delete process.env.PI_SBX_REBUILD;
	assert.equal(builds.length, 1, "the rebuild has not started");

	builds[0].fail(new Error("build broke"));
	await common;
	await tick();
	assert.deepEqual(builds.map((b) => b.rebuild), [false, true], "one rebuild, shared by both --rebuild opens");
	builds[1].finish();
	await Promise.all(rebuilds.map((o) => o.result));
	assert.deepEqual(rebuilds.map((o) => waiting(o.log)), [1, 1]);
});
