import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { BUILTIN_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";

sandboxAdapterConformance(() => ({
	...createTestDockerAdapter(),
	dockerfile: readFileSync(join(BUILTIN_ENVIRONMENT.dir, "Dockerfile"), "utf8"),
}));

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

test("docker: the container is unprivileged, without the host's Docker socket, and commands run as root", async () => {
	const { adapter } = docker;
	const image = await adapter.ensureImage(BUILTIN_ENVIRONMENT, environmentKey(BUILTIN_ENVIRONMENT, "docker"), () => {});
	const id = await adapter.create(image);
	const inspect = JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8" }))[0];
	assert.equal(inspect.HostConfig.Privileged, false);
	assert.deepEqual(inspect.Mounts, []);
	assert.equal(inspect.Config.Labels["pi-sandboxed.adapter"], "docker");
	let out = "";
	await adapter.exec(id, "id -u; test -e /var/run/docker.sock || echo no-socket", { cwd: "/", onData: (d) => (out += d) });
	assert.equal(out, "0\nno-socket\n");
});
