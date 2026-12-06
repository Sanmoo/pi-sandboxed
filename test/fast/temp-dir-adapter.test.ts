import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lateTrailingStream } from "../helpers/adapter-conformance.ts";
import { tempDir } from "../helpers/temp.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";

const run = async (adapter: ReturnType<typeof createTempDirAdapter>, id: string, command: string, env?: Record<string, string>) => {
	let out = "";
	const { exitCode } = await adapter.exec(id, command, { cwd: "/workspace", env, onData: (d) => (out += d) });
	return { exitCode, out };
};

test("temp-dir double: lifecycle, exec with env, send and receive", async () => {
	const adapter = createTempDirAdapter();
	const image = await adapter.ensureImage({ dir: "/nowhere" }, "k1", () => {});
	const id = await adapter.create(image);
	assert.deepEqual(await adapter.list(), [{ id, state: "running" }]);

	assert.deepEqual(await run(adapter, id, 'echo "$GREETING"; exit 3', { GREETING: "hi" }), { exitCode: 3, out: "hi\n" });

	const hostDir = tempDir("test");
	writeFileSync(join(hostDir, "a.txt"), "payload");
	await adapter.send(id, spawn("tar", ["-c", "-C", hostDir, "-f", "-", "a.txt"]).stdout, "/workspace/in");
	assert.equal((await run(adapter, id, "cat in/a.txt")).out, "payload");

	const outDir = tempDir("test");
	const untar = spawn("tar", ["-x", "-C", outDir, "-f", "-"], { stdio: ["pipe", "ignore", "inherit"] });
	(await adapter.receive(id, "/workspace/in")).pipe(untar.stdin);
	await new Promise((resolve) => untar.on("close", resolve));
	assert.equal(readFileSync(join(outDir, "in/a.txt"), "utf8"), "payload");

	await adapter.stop(id);
	await assert.rejects(run(adapter, id, "true"), /stopped/);
	await adapter.resume(id);
	assert.equal((await run(adapter, id, "true")).exitCode, 0);

	await adapter.destroy(id);
	assert.deepEqual(await adapter.list(), []);
	assert.equal(existsSync(adapter.hostPath(id, "/")), false);
});

test("temp-dir double: abort rejects exec", async () => {
	const adapter = createTempDirAdapter();
	const id = await adapter.create("img");
	await assert.rejects(
		adapter.exec(id, "sleep 5", { cwd: "/workspace", signal: AbortSignal.timeout(50) }),
		{ name: "AbortError" },
	);
});

test("temp-dir double: send waits for the end of the stream, even when it comes after the end of the archive", async () => {
	const adapter = createTempDirAdapter();
	const id = await adapter.create("img");
	await adapter.send(id, lateTrailingStream(), "/workspace/late");
	assert.equal((await run(adapter, id, "cat late/b.txt")).out, "late");
});
