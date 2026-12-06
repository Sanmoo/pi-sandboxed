// Seam 2: the Sandbox adapter conformance suite. Each real adapter's slow test calls `sandboxAdapterConformance`
// with a factory; the suite builds its own environments, so every run gets fresh Environment keys.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import type { SandboxAdapter, SandboxEnvironment } from "../../src/adapter.ts";
import { environmentKey } from "../../src/environment.ts";
import { tempDir } from "./temp.ts";

export interface ConformanceTarget {
	adapter: SandboxAdapter;
	/** A Dockerfile that is a valid environment for this adapter; the suite appends its own instructions. */
	dockerfile: string;
	/** Removes whatever the run left behind (Sandboxes, images). */
	cleanup(): Promise<void>;
}

export function sandboxAdapterConformance(setup: () => ConformanceTarget | Promise<ConformanceTarget>) {
	let target: ConformanceTarget;
	let adapter: SandboxAdapter;
	let image: string;
	const created: string[] = [];

	/** An environment unique to this run, whose image ignores the Sandbox's needs: non-root USER, failing ENTRYPOINT/CMD. */
	const environment = (runId: string): SandboxEnvironment => {
		const dir = tempDir("conformance-env");
		writeFileSync(join(dir, "run-id"), runId);
		writeFileSync(
			join(dir, "Dockerfile"),
			`${target.dockerfile}
USER root
COPY run-id /run-id
RUN cat /proc/sys/kernel/random/uuid > /built-at
USER nobody
ENTRYPOINT ["false"]
CMD ["false"]
`,
		);
		return { dir };
	};
	const ensure = (env: SandboxEnvironment, log: string[] = []) =>
		adapter.ensureImage(env, environmentKey(env, adapter.name), (line) => log.push(line));
	const create = async (ref: string) => {
		const id = await adapter.create(ref);
		created.push(id);
		return id;
	};
	const run = async (id: string, command: string, env?: Record<string, string>, cwd = "/workspace") => {
		let out = "";
		const { exitCode } = await adapter.exec(id, command, { cwd, env, onData: (d) => (out += d) });
		return { exitCode, out };
	};
	const cat = async (id: string, path: string) => (await run(id, `cat ${path}`)).out;

	before(async () => {
		target = await setup();
		adapter = target.adapter;
	});
	after(async () => {
		for (const id of created) await adapter.destroy(id).catch(() => {});
		await target.cleanup();
	});

	test("ensureImage builds a new Environment key, logging progress, and reuses an existing one", async () => {
		const runId = randomUUID();
		const env = environment(runId);
		const log: string[] = [];
		image = await ensure(env, log);
		assert.ok(log.length > 0, "the build logs progress");
		const first = await create(image);
		assert.equal(await cat(first, "/run-id"), runId);

		assert.equal(await ensure(environment(runId)), image, "same files, same image");
		const reused = await create(image);
		assert.equal(await cat(reused, "/built-at"), await cat(first, "/built-at"), "not rebuilt");

		const otherId = randomUUID();
		const other = await ensure(environment(otherId));
		assert.notEqual(other, image);
		assert.equal(await cat(await create(other), "/run-id"), otherId);
	});

	test("ensureImage fails with the build's output when the environment does not build", async () => {
		const dir = tempDir("conformance-env");
		writeFileSync(join(dir, "Dockerfile"), `${target.dockerfile}\nRUN echo "broken step ${randomUUID()}" && exit 3\n`);
		await assert.rejects(ensure({ dir }), /broken step/);
	});

	test("a Sandbox works despite the image's USER, ENTRYPOINT and CMD", async () => {
		const id = await create(image);
		assert.deepEqual(await run(id, "pwd"), { exitCode: 0, out: "/workspace\n" });
		assert.deepEqual(await run(id, "echo x > file && cat file"), { exitCode: 0, out: "x\n" });
		assert.ok((await adapter.list()).some((s) => s.id === id && s.state === "running"));
	});

	test("exec streams output, returns the exit code and uses only the given env", async () => {
		const id = await create(image);
		process.env.PI_SBX_CONFORMANCE_HOST_SECRET = "leak";
		try {
			assert.deepEqual(await run(id, 'echo "$GREETING"; exit 3', { GREETING: "hi there" }), { exitCode: 3, out: "hi there\n" });
			assert.deepEqual(await run(id, 'echo "[$PI_SBX_CONFORMANCE_HOST_SECRET]" >&2'), { exitCode: 0, out: "[]\n" });
		} finally {
			delete process.env.PI_SBX_CONFORMANCE_HOST_SECRET;
		}
		assert.deepEqual(await run(id, "pwd", {}, "/tmp"), { exitCode: 0, out: "/tmp\n" });
	});

	test("aborting exec rejects and stops the command inside the Sandbox", async () => {
		const id = await create(image);
		await assert.rejects(
			adapter.exec(id, "sleep 2; touch /tmp/finished", { cwd: "/workspace", signal: AbortSignal.timeout(500) }),
		);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		assert.equal((await run(id, "test -e /tmp/finished")).exitCode, 1, "the command kept running");
	});

	test("send extracts a tar into a directory and receive returns a path under its basename", async () => {
		const id = await create(image);
		const hostDir = tempDir("conformance");
		writeFileSync(join(hostDir, "a.txt"), "payload");
		await adapter.send(id, spawn("tar", ["-c", "-C", hostDir, "-f", "-", "a.txt"]).stdout, "/workspace/in/deep");
		assert.equal(await cat(id, "in/deep/a.txt"), "payload");

		const outDir = tempDir("conformance");
		const untar = spawn("tar", ["-x", "-C", outDir, "-f", "-"], { stdio: ["pipe", "ignore", "inherit"] });
		(await adapter.receive(id, "/workspace/in")).pipe(untar.stdin);
		assert.deepEqual(await once(untar, "close"), [0, null]);
		assert.equal(readFileSync(join(outDir, "in/deep/a.txt"), "utf8"), "payload");
	});

	test("send waits for the end of the stream, even when it comes after the end of the archive", async () => {
		const id = await create(image);
		await adapter.send(id, lateTrailingStream(), "/workspace/late");
		assert.equal(await cat(id, "late/b.txt"), "late");
	});

	test("stop, resume and destroy: files survive a stop, a stopped Sandbox cannot run commands", async () => {
		const id = await create(image);
		await run(id, "echo kept > kept");
		await adapter.stop(id);
		assert.ok((await adapter.list()).some((s) => s.id === id && s.state === "stopped"));
		await assert.rejects(run(id, "true"));
		await assert.rejects(run(id, "exit 1"), "a stopped Sandbox is not an exit code");

		await adapter.resume(id);
		assert.ok((await adapter.list()).some((s) => s.id === id && s.state === "running"));
		assert.equal(await cat(id, "kept"), "kept\n");

		await adapter.destroy(id);
		assert.ok(!(await adapter.list()).some((s) => s.id === id));
	});
}

/**
 * A tar archive whose stream ends a while after its last byte, like the output of a `tar -c` process that has not
 * exited yet: an extractor that stops at the end-of-archive marker closes its input before the stream ends.
 */
export function lateTrailingStream() {
	const dir = tempDir("conformance");
	writeFileSync(join(dir, "b.txt"), "late");
	const archive = execFileSync("tar", ["-c", "-C", dir, "-f", "-", "b.txt"]);
	return Readable.from(
		(async function* () {
			yield archive;
			await new Promise((resolve) => setTimeout(resolve, 200));
		})(),
	);
}
