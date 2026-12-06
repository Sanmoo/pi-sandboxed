// The docker-dind adapter: Seam 2 conformance suite, its container shape, and `docker run` inside through Seam 1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createDockerDindAdapter } from "../../src/adapters/docker.ts";
import { BUILTIN_DOCKERD_ENVIRONMENT, BUILTIN_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { createExtension } from "../../src/index.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";
import { startSeam1 } from "../helpers/seam1.ts";

sandboxAdapterConformance(() => ({
	...createTestDockerAdapter(createDockerDindAdapter),
	dockerfile: readFileSync(join(BUILTIN_DOCKERD_ENVIRONMENT.dir, "Dockerfile"), "utf8"),
}));

const dind = createTestDockerAdapter(createDockerDindAdapter);
after(() => dind.cleanup());

const run = async (id: string, command: string) => {
	let out = "";
	const { exitCode } = await dind.adapter.exec(id, command, { cwd: "/", onData: (d) => (out += d) });
	return { exitCode, out };
};

test("docker-dind: a privileged container whose dockerd runs containers, also after stop and resume", async () => {
	const { adapter } = dind;
	assert.deepEqual(adapter.contract, ["dockerd"]);
	const env = BUILTIN_DOCKERD_ENVIRONMENT;
	const image = await adapter.ensureImage(env, environmentKey(env, "docker-dind"), () => {});
	const id = await adapter.create(image);
	const inspect = JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8" }))[0];
	assert.equal(inspect.HostConfig.Privileged, true);
	assert.equal(inspect.Config.Labels["pi-sandboxed.adapter"], "docker-dind");
	assert.deepEqual(await run(id, "docker run --rm -q alpine:3.22 echo inner"), { exitCode: 0, out: "inner\n" }, "ready right after create");

	await adapter.stop(id);
	await adapter.resume(id);
	assert.deepEqual(await run(id, "docker run --rm -q alpine:3.22 echo again"), { exitCode: 0, out: "again\n" }, "ready right after resume");

	const volumes = inspect.Mounts.map((m: { Name: string }) => m.Name);
	await adapter.destroy(id);
	const left = execFileSync("docker", ["volume", "ls", "-q"], { encoding: "utf8" }).split("\n");
	assert.ok(volumes.every((v: string) => !left.includes(v)), "destroy removes the daemon's volume");
});

test("docker-dind: a session on the built-in environment can `docker run`", async () => {
	const h = await startSeam1({
		extensions: [createExtension({ "docker-dind": dind.adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker-dind" },
	});
	try {
		const log = h.ui.notifications.map((n) => n.message).join("\n");
		assert.match(log, /contract: ok; optional CLIs: .*docker/, log);
		const result = await h.callTool("bash", { command: "docker run --rm -q alpine:3.22 echo from-inner-container" });
		assert.equal(result.isError, false, `${result.text}\n${log}`);
		assert.equal(result.text.trim(), "from-inner-container");
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · docker-dind · running");
	} finally {
		await h.dispose();
		for (const { id } of await dind.adapter.list()) await dind.adapter.destroy(id);
	}
});

test("docker-dind: an environment without dockerd refuses to open, naming it", async () => {
	const h = await startSeam1({
		extensions: [createExtension({ "docker-dind": dind.adapter })],
		env: { PI_SBX: "1" },
		files: {
			".pi-sbx/config.json": JSON.stringify({ profiles: { dind: { adapter: "docker-dind", environment: "plain" } } }),
			".pi-sbx/plain/Dockerfile": readFileSync(join(BUILTIN_ENVIRONMENT.dir, "Dockerfile"), "utf8"),
		},
	});
	try {
		assert.match(h.ui.notifications.map((n) => n.message).join("\n"), /contract: failed: .*missing: dockerd$/m);
		assert.equal(h.shutdowns(), 1, "the session does not open");
		await assert.rejects(h.userBash("echo hi"), /Sandbox unreachable/);
		assert.deepEqual(await dind.adapter.list(), [], "the failed Sandbox is removed");
	} finally {
		await h.dispose();
	}
});
