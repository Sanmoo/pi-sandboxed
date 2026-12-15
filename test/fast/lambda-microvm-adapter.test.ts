// The lambda-microvm adapter over a double of the AWS SDK clients in which a "MicroVM" is the real runner started as a
// local process (no Docker needed): exec, abort and send/receive go through the real runner, the
// image build through a fake S3 bucket.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import type {
	CreateMicrovmImageRequest,
	RunMicrovmRequest,
	UpdateMicrovmImageRequest,
} from "@aws-sdk/client-lambda-microvms";
import {
	createLambdaMicrovmAdapter,
	type LambdaMicrovmClients,
	RUNNER_SOURCE,
} from "../../src/adapters/lambda-microvm.ts";
import type { LambdaMicrovmConfig } from "../../src/config.ts";
import { lateTrailingStream } from "../helpers/adapter-conformance.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LambdaMicrovmConfig = {
	region: "us-east-1",
	bucket: "pi-sbx-123456789012-us-east-1",
	buildRoleArn: "arn:aws:iam::123456789012:role/pi-sbx-microvm-build",
};
const BASE_IMAGE_ARN = "arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1";

const freePort = async () => {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	server.close();
	return port;
};

interface FakeVm {
	id: string;
	imageArn: string;
	state: string;
	endpoint: string;
	hooks: string;
	runner: ChildProcess;
}
interface FakeImage {
	imageArn: string;
	name: string;
	versions: { version: string; zip: Buffer; input: CreateMicrovmImageRequest | UpdateMicrovmImageRequest }[];
}

const runners: ChildProcess[] = [];
/** Kills a runner with its forked server (it leads its own process group). */
const kill = (runner: ChildProcess) => {
	try {
		process.kill(-runner.pid!, "SIGKILL");
	} catch {}
};
after(() => runners.forEach(kill));

/**
 * The SDK double. A build records the zip the "S3" bucket holds at that moment and fails when `buildFails` is set; a
 * MicroVM is the runner as a local process, whose run hook is called as the service does.
 */
function sdkDouble({ buildFails }: { buildFails?: string } = {}) {
	const objects = new Map<string, Buffer>();
	const images = new Map<string, FakeImage>();
	const vms = new Map<string, FakeVm>();
	const runs: RunMicrovmRequest[] = [];
	const zipOf = (uri: string | undefined) => {
		const key = uri!.replace(`s3://${CONFIG.bucket}/`, "");
		const zip = objects.get(key);
		assert.ok(zip, `${uri} is in the bucket when the build starts`);
		return zip;
	};
	const image = (identifier: string) => [...images.values()].find((i) => i.name === identifier || i.imageArn === identifier);
	const vm = (id: string) => {
		const found = vms.get(id);
		if (!found) throw Object.assign(new Error(`${id} not found`), { name: "ResourceNotFoundException" });
		return found;
	};
	const clients: LambdaMicrovmClients = {
		pricing: {
			// Round list prices, so the Cost estimate shows its parts: $1 per vCPU-second, $100 per GB read, $1000 per GB written.
			async getProducts({ Filters = [] }) {
				const group = Filters.find((f) => f.Field === "group")?.Value ?? "";
				const usd = { "AWS-Lambda-MicroVM-vCPU-Second-ARM": "1", "AWS-Lambda-MicroVM-Memory-GB-Second-ARM": "0", "AWS-Lambda-MicroVM-Snapshot-Read-GB": "100", "AWS-Lambda-MicroVM-Snapshot-Write-GB": "1000" }[group];
				const product = { terms: { OnDemand: { offer: { priceDimensions: { rate: { pricePerUnit: { USD: usd } } } } } } };
				return { PriceList: usd ? [JSON.stringify(product)] : [] };
			},
		},
		s3: {
			async putObject({ Bucket, Key, Body }) {
				assert.equal(Bucket, CONFIG.bucket);
				objects.set(Key!, Buffer.from(Body as Uint8Array));
				return {};
			},
			async deleteObject({ Key }) {
				objects.delete(Key!);
				return {};
			},
		},
		microvms: {
			async listManagedMicrovmImages() {
				return { items: [{ imageArn: "arn:aws:lambda:us-east-1:aws:microvm-image:other-1" }, { imageArn: BASE_IMAGE_ARN }] };
			},
			async listMicrovmImages({ nameFilter = "" }) {
				return {
					items: [...images.values()]
						.filter((i) => i.name.includes(nameFilter))
						.map((i) => ({
							imageArn: i.imageArn,
							name: i.name,
							state: buildFails ? "CREATE_FAILED" : "CREATED",
							latestActiveImageVersion: buildFails ? undefined : i.versions.at(-1)!.version,
						})),
				};
			},
			async createMicrovmImage(input) {
				const imageArn = `arn:aws:lambda:us-east-1:123456789012:microvm-image:${input.name}`;
				images.set(input.name!, { imageArn, name: input.name!, versions: [{ version: "1.0", zip: zipOf(input.codeArtifact?.uri), input }] });
				return { imageArn, imageVersion: "1.0" };
			},
			async updateMicrovmImage(input) {
				const found = image(input.imageIdentifier!)!;
				const version = `${found.versions.length + 1}.0`;
				found.versions.push({ version, zip: zipOf(input.codeArtifact?.uri), input });
				return { imageArn: found.imageArn, imageVersion: version };
			},
			async getMicrovmImageVersion() {
				return buildFails ? { state: "FAILED", stateReason: buildFails } : { state: "SUCCESSFUL" };
			},
			async runMicrovm(input) {
				runs.push(input);
				const [port, hooksPort] = [await freePort(), await freePort()];
				const runner = spawn("python3", ["-I", RUNNER_SOURCE], {
					env: {
						PATH: process.env.PATH,
						PI_SBX_RUNNER_PORT: String(port),
						PI_SBX_RUNNER_HOOKS_PORT: String(hooksPort),
					},
					stdio: ["ignore", "inherit", "inherit"],
					detached: true,
				});
				runners.push(runner);
				// The service calls the ready hook during the build, before the snapshot, until it answers 200; then the run hook.
				for (let i = 0; ; i++) {
					const hook = await fetch(`http://127.0.0.1:${hooksPort}/aws/lambda-microvms/runtime/v1/ready`, { method: "POST" }).catch((error) => (i < 100 ? undefined : Promise.reject(error)));
					if (hook?.status === 200) break;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				assert.equal((await fetch(`http://127.0.0.1:${hooksPort}/aws/lambda-microvms/runtime/v1/run`, { method: "POST" })).status, 200);
				const id = `microvm-${randomUUID()}`;
				const endpoint = `http://127.0.0.1:${port}`;
				vms.set(id, { id, imageArn: image(input.imageIdentifier!)!.imageArn, state: "RUNNING", endpoint, hooks: `http://127.0.0.1:${hooksPort}`, runner });
				return { microvmId: id };
			},
			async getMicrovm({ microvmIdentifier }) {
				const { state, endpoint } = vm(microvmIdentifier!);
				return { microvmId: microvmIdentifier, state, endpoint };
			},
			async createMicrovmAuthToken({ microvmIdentifier }) {
				vm(microvmIdentifier!);
				return { authToken: { "X-aws-proxy-auth": "aws-proxy-token" } };
			},
			// The service calls the suspend and resume hooks, as it does the run hook.
			async suspendMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				await fetch(`${found.hooks}/aws/lambda-microvms/runtime/v1/suspend`, { method: "POST" });
				found.state = "SUSPENDED";
				return {};
			},
			async resumeMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				await fetch(`${found.hooks}/aws/lambda-microvms/runtime/v1/resume`, { method: "POST" });
				found.state = "RUNNING";
				return {};
			},
			async terminateMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				found.state = "TERMINATED";
				kill(found.runner);
				return {};
			},
			async listMicrovms({ imageIdentifier }) {
				const arn = image(imageIdentifier!)?.imageArn;
				return {
					items: [...vms.values()].filter((v) => v.imageArn === arn).map((v) => ({ microvmId: v.id, state: v.state })),
				};
			},
			// Image deletion is exercised over the in-memory double only.
			async listMicrovmImageVersions() {
				throw new Error("not modelled by this double");
			},
			async deleteMicrovmImage() {
				throw new Error("not modelled by this double");
			},
			async deleteMicrovmImageVersion() {
				throw new Error("not modelled by this double");
			},
		},
	};
	return { clients, objects, images, vms, runs };
}

/** A Sandbox environment directory holding `files`. */
function environment(files: Record<string, string> = { Dockerfile: "FROM alpine:3.22\n" }) {
	const dir = tempDir("lm-env");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return { dir };
}

/** The adapter over a double, with an image built and one MicroVM created. */
async function sandbox(double = sdkDouble()) {
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients });
	const image = await adapter.ensureImage(environment(), randomUUID(), () => {});
	const id = await adapter.create(image);
	const cwd = tempDir("lm-cwd");
	const run = async (command: string, options: { env?: Record<string, string>; cwd?: string } = {}) => {
		let out = "";
		const { exitCode } = await adapter.exec(id, command, { cwd, ...options, onData: (d) => (out += d) });
		return { exitCode, out };
	};
	return { adapter, double, image, id, cwd, run };
}

test("exec runs bash in the cwd with only the given env, streams output and returns the exit code", async () => {
	const { run, cwd } = await sandbox();
	process.env.PI_SBX_LM_HOST_SECRET = "leak";
	try {
		assert.deepEqual(await run('echo "$GREETING"; echo err >&2; exit 3', { env: { GREETING: "hi there" } }), {
			exitCode: 3,
			out: "hi there\nerr\n",
		});
		assert.deepEqual(await run('echo "[$PI_SBX_LM_HOST_SECRET]"; pwd'), { exitCode: 0, out: `[]\n${cwd}\n` });
	} finally {
		delete process.env.PI_SBX_LM_HOST_SECRET;
	}
	const big = await run("head -c 3000000 /dev/zero | tr '\\0' x");
	assert.equal(big.out.length, 3_000_000);
});

test("aborting exec rejects and kills the command's process group in the MicroVM", async () => {
	const { adapter, id, cwd, run } = await sandbox();
	await assert.rejects(
		adapter.exec(id, "(sleep 1; touch child-finished) & sleep 1; touch finished", { cwd, signal: AbortSignal.timeout(300) }),
	);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.deepEqual(await run("ls"), { exitCode: 0, out: "" }, "neither the command nor its child kept running");
});

test("an exec whose stream is cut without an exit code rejects instead of succeeding", async () => {
	const { adapter, double, id, cwd } = await sandbox();
	let out = "";
	const running = adapter.exec(id, "echo started; sleep 5", { cwd, onData: (d) => (out += d) });
	while (!out) await new Promise((resolve) => setTimeout(resolve, 20));
	kill(double.vms.get(id)!.runner);
	await assert.rejects(running);
});

test("send extracts a tar into a directory and receive returns a path under its basename", async () => {
	const { adapter, id, cwd, run } = await sandbox();
	const hostDir = tempDir("lm-host");
	writeFileSync(join(hostDir, "a.txt"), "payload");
	await adapter.send(id, spawn("tar", ["-c", "-C", hostDir, "-f", "-", "a.txt"]).stdout, `${cwd}/in/deep`);
	assert.deepEqual(await run("cat in/deep/a.txt"), { exitCode: 0, out: "payload" });

	await adapter.send(id, lateTrailingStream(), `${cwd}/late`);
	assert.deepEqual(await run("cat late/b.txt"), { exitCode: 0, out: "late" });

	const outDir = tempDir("lm-host");
	const untar = spawn("tar", ["-x", "-C", outDir, "-f", "-"], { stdio: ["pipe", "ignore", "inherit"] });
	(await adapter.receive(id, `${cwd}/in`)).pipe(untar.stdin);
	assert.deepEqual(await once(untar, "close"), [0, null]);
	assert.equal(readFileSync(join(outDir, "in/deep/a.txt"), "utf8"), "payload");

	await assert.rejects(adapter.receive(id, `${cwd}/missing`), /missing: no such file/);
	await assert.rejects(
		adapter.send(id, Readable.from([Buffer.from("not a tar archive")]), `${cwd}/bad`),
		/tar -x exited/,
	);
});

/** Every entry of a zip archive with its content and Unix mode, read by Python's zipfile (an independent reader). */
function unzip(archive: Buffer): Record<string, { content: string; mode: string }> {
	const file = join(tempDir("lm-zip"), "build.zip");
	writeFileSync(file, archive);
	const script =
		"import json, sys, zipfile\n" +
		"z = zipfile.ZipFile(sys.argv[1])\n" +
		"print(json.dumps({i.filename: {'content': z.read(i).decode(), 'mode': oct(i.external_attr >> 16 & 0o777)} for i in z.infolist()}))";
	return JSON.parse(execFileSync("python3", ["-I", "-c", script, file], { encoding: "utf8" }));
}

test("ensureImage builds from a zip of the environment directory, the runner and the layer, then deletes the zip", async () => {
	const double = sdkDouble();
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients });
	const env = environment({ Dockerfile: "FROM alpine:3.22\nUSER nobody\n", "scripts/setup.sh": "echo hi" });
	chmodSync(join(env.dir, "scripts/setup.sh"), 0o755);
	const log: string[] = [];
	const image = await adapter.ensureImage(env, "0123abcd", (line) => log.push(line));

	assert.equal(image, "pi-sbx-0123abcd");
	assert.match(log.join("\n"), /building image pi-sbx-0123abcd/);
	assert.equal(double.objects.size, 0, "the zip is deleted from the bucket after the build");
	const [{ zip, input }] = double.images.get(image)!.versions;
	const entries = unzip(zip);
	assert.deepEqual(Object.keys(entries).sort(), [".pi-sbx-runner/runner.py", "Dockerfile", "scripts/setup.sh"]);
	assert.equal(entries["scripts/setup.sh"].content, "echo hi");
	assert.equal(entries[".pi-sbx-runner/runner.py"].content, readFileSync(RUNNER_SOURCE, "utf8"));
	assert.equal(entries["scripts/setup.sh"].mode, "0o755");
	const dockerfile = entries.Dockerfile.content;
	assert.ok(dockerfile.startsWith("FROM alpine:3.22\nUSER nobody\n"), "the environment's Dockerfile comes first");
	const layer = dockerfile.slice(dockerfile.lastIndexOf("USER nobody"));
	assert.match(layer, /\nUSER root\n/);
	assert.match(layer, /\nCOPY \.pi-sbx-runner\/runner\.py /);
	assert.match(layer, /missing: python3/);
	assert.match(layer, /\nENTRYPOINT \["python3", /);

	assert.equal(input.baseImageArn, BASE_IMAGE_ARN);
	assert.equal(input.buildRoleArn, CONFIG.buildRoleArn);
	assert.deepEqual(input.cpuConfigurations, [{ architecture: "ARM_64" }]);
	assert.deepEqual(input.resources, [{ minimumMemoryInMiB: 2048 }]);
	assert.deepEqual(input.additionalOsCapabilities, ["ALL"], "dockerd can run in the MicroVM");
	assert.deepEqual(
		input.hooks,
		{ port: 9000, microvmHooks: { run: "ENABLED", suspend: "ENABLED", resume: "ENABLED" }, microvmImageHooks: { ready: "ENABLED" } },
		"the service requires the ready hook with the lifecycle hooks the Cost estimate counts by",
	);
	assert.deepEqual((input as CreateMicrovmImageRequest).tags, { "pi-sandboxed.adapter": "lambda-microvm" });
});

test("ensureImage reuses a built image, and a rebuild makes a new version of it", async () => {
	const double = sdkDouble();
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients });
	const env = environment();
	const image = await adapter.ensureImage(env, "key1", () => {}, { image: { architecture: "x86_64", memoryMiB: 4096 } });
	assert.equal(await adapter.ensureImage(env, "key1", () => {}, { image: { architecture: "x86_64", memoryMiB: 4096 } }), image);
	assert.equal(double.images.get(image)!.versions.length, 1, "not rebuilt");

	assert.equal(await adapter.ensureImage(env, "key1", () => {}, { rebuild: true, image: { architecture: "x86_64", memoryMiB: 4096 } }), image);
	const versions = double.images.get(image)!.versions;
	assert.equal(versions.length, 2);
	assert.deepEqual(versions[1].input.cpuConfigurations, [{ architecture: "X86_64" }]);
	assert.deepEqual(versions[1].input.resources, [{ minimumMemoryInMiB: 4096 }]);
	assert.equal(versions[1].input.hooks?.microvmImageHooks?.ready, "ENABLED", "an update enables the ready hook too");
	assert.equal(double.objects.size, 0);
});

test("a failed build rejects with the service's reason and still deletes the zip", async () => {
	const double = sdkDouble({ buildFails: "the Sandbox environment does not meet the lambda-microvm Contract; missing: python3" });
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients });
	await assert.rejects(adapter.ensureImage(environment(), "key2", () => {}), /FAILED: .*missing: python3/);
	assert.equal(double.objects.size, 0);
});

test("create runs the MicroVM for 8 h at most, idle-suspended after idleStopMinutes and never resumed by a request", async () => {
	const double = sdkDouble();
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients });
	const image = await adapter.ensureImage(environment(), randomUUID(), () => {});
	await adapter.create(image, 15);
	await adapter.create(image);
	const [first, second] = double.runs;
	assert.equal(first.imageIdentifier, double.images.get(image)!.imageArn, "RunMicrovm takes the image's ARN, not its name");
	assert.equal(first.maximumDurationInSeconds, 28800);
	assert.deepEqual(first.idlePolicy, { maxIdleDurationSeconds: 900, suspendedDurationSeconds: 28800, autoResumeEnabled: false });
	assert.equal(second.idlePolicy?.maxIdleDurationSeconds, 600, "10 minutes by default");
});

test("list finds the adapter's MicroVMs through its images: suspended ones are stopped, terminated ones gone", async () => {
	const { adapter, double, id, image } = await sandbox();
	const other = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, imagePrefix: "someone-else-" });
	const foreign = await other.create(await other.ensureImage(environment(), "key3", () => {}));
	const second = await adapter.create(image);
	const own = async () => (await adapter.list()).sort((a, b) => a.id.localeCompare(b.id));
	const expected = (states: Record<string, string>) =>
		Object.entries(states)
			.map(([key, state]) => ({ id: key, state }))
			.sort((a, b) => a.id.localeCompare(b.id));

	assert.deepEqual(await own(), expected({ [id]: "running", [second]: "running" }));
	await adapter.stop(id);
	assert.deepEqual(await own(), expected({ [id]: "stopped", [second]: "running" }));
	await adapter.resume(id);
	await adapter.destroy(second);
	assert.deepEqual(await own(), expected({ [id]: "running" }));
	assert.deepEqual(await other.list(), [{ id: foreign, state: "running" }]);
});

test("the runner counts the seconds between its run or resume hook and its suspend hook, which the Cost estimate charges", async () => {
	const started = performance.now();
	const { adapter, id } = await sandbox();
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	await pause(400);
	await adapter.stop(id);
	await pause(800);
	await adapter.resume(id);
	await pause(400);
	// 2 GB snapshots: read on the run and the resume (2 × 2 × $100), written on the suspend (2 × $1000).
	const seconds = (await adapter.costEstimate!(id))! - 2400;
	// The setup's time on counts too, and a loaded host stretches it: bound by the time elapsed, less the 0.8 s suspended.
	const elapsed = (performance.now() - started) / 1000;
	assert.ok(seconds >= 0.8 && seconds < elapsed - 0.8, `${seconds} s on of ${elapsed} s, without the 0.8 s suspended`);
});
