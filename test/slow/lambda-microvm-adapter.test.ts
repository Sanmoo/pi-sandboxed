// Seam 2: the lambda-microvm adapter passes the Sandbox adapter conformance suite over the Docker-backed double of the
// AWS clients (no AWS account needed), with the runner as each container's PID 1.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createLambdaMicrovmAdapter } from "../../src/adapters/lambda-microvm.ts";
import type { LambdaMicrovmConfig } from "../../src/config.ts";
import { BUILTIN_ENVIRONMENT, BUILTIN_PYTHON_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { lambdaMicrovmsDockerDouble } from "../helpers/lambda-microvms-docker.ts";
import { tempDir } from "../helpers/temp.ts";

// The runner token file lives in the config dir: never the user's own.
process.env.PI_SBX_CONFIG_DIR = tempDir("config");

const CONFIG: LambdaMicrovmConfig = {
	region: "us-east-1",
	bucket: "pi-sbx-000000000000-us-east-1",
	buildRoleArn: "arn:aws:iam::000000000000:role/pi-sbx-microvm-build",
	architecture: "arm64",
};

function testAdapter() {
	const double = lambdaMicrovmsDockerDouble();
	// A prefix per run, so `list` only sees this run's MicroVMs.
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, imagePrefix: `pi-sbx-test-${randomUUID().slice(0, 8)}-` });
	return { adapter, double };
}

sandboxAdapterConformance(() => {
	const { adapter, double } = testAdapter();
	return {
		adapter,
		dockerfile: readFileSync(join(BUILTIN_PYTHON_ENVIRONMENT.dir, "Dockerfile"), "utf8"),
		async cleanup() {
			assert.equal(double.objects.size, 0, "no build zip is left in the bucket");
			await double.cleanup();
		},
	};
});

const { adapter, double } = testAdapter();
after(() => double.cleanup());

test("lambda-microvm: an environment without python3 fails to build, naming it as missing from the Contract", async () => {
	// The minimal built-in environment has the base Contract only.
	const dir = tempDir("lm-env");
	writeFileSync(join(dir, "Dockerfile"), readFileSync(join(BUILTIN_ENVIRONMENT.dir, "Dockerfile"), "utf8"));
	await assert.rejects(adapter.ensureImage({ dir }, environmentKey({ dir }, adapter.name), () => {}), /missing: python3/);
	assert.equal(double.objects.size, 0);
});

test("lambda-microvm: the built-in environment meets the Contract and the runner reaps orphans as PID 1", async () => {
	const env = BUILTIN_PYTHON_ENVIRONMENT;
	const id = await adapter.create(await adapter.ensureImage(env, environmentKey(env, adapter.name), () => {}));
	let out = "";
	const run = (command: string) => adapter.exec(id, command, { cwd: "/", onData: (d) => (out += d) });
	await run("for t in sh bash git tar find grep python3; do command -v $t >/dev/null || echo missing $t; done");
	assert.equal(out, "");
	// A background job outlives its shell and is reparented to PID 1, which must reap it rather than leave a zombie.
	await run("sleep 0.2 &");
	await new Promise((resolve) => setTimeout(resolve, 1000));
	await run("grep -s '^State:.*Z' /proc/[0-9]*/status; cat /proc/1/cmdline | tr '\\0' ' '");
	assert.match(out, /^python3 \/\.pi-sbx-runner\/runner\.py $/);
	await adapter.destroy(id);
});
