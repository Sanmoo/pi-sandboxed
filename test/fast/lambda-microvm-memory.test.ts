// The baseline memory of a lambda-microvm Sandbox, chosen by its Sandbox profile (#89), through sessions (Seam 1) over
// the in-memory double of the AWS clients.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import type { ImageSettings } from "../../src/adapter.ts";
import { createLambdaMicrovmAdapter } from "../../src/adapters/lambda-microvm.ts";
import { environmentKey } from "../../src/environment.ts";
import { createExtension } from "../../src/index.ts";
import { STATUS_KEY } from "../../src/sandbox.ts";
import { lambdaMicrovmsMemoryDouble } from "../helpers/lambda-microvms-memory.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG = {
	region: "us-east-1",
	bucket: "pi-sbx-123456789012-us-east-1",
	buildRoleArn: "arn:aws:iam::123456789012:role/pi-sbx-microvm-build",
};

type Double = ReturnType<typeof lambdaMicrovmsMemoryDouble>;

function configDir() {
	const dir = tempDir("config");
	writeFileSync(join(dir, "config.json"), JSON.stringify({ lambdaMicrovm: CONFIG }));
	return dir;
}

/** A repository whose `.pi-sbx/config.json` declares `profiles`, all on the `env` environment. */
function project(profiles: Record<string, object>, extra: object = {}) {
	const cwd = tempDir("repo");
	for (const [path, content] of Object.entries({ ".pi-sbx/config.json": JSON.stringify({ ...extra, profiles }), ".pi-sbx/env/Dockerfile": "FROM alpine:3.22\n" })) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	return cwd;
}

/** Opens a session over `double` (and a temp-dir `docker` adapter), with `env` added and every consent given, then closes it. */
async function session(double: Double, env: Record<string, string | undefined>, options: { cwd?: string; config?: string; persist?: boolean; sessionFile?: string } = {}) {
	const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
	const h = await startSeam1({
		extensions: [createExtension({ "lambda-microvm": adapter, docker: createTempDirAdapter("docker") })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: options.config ?? configDir(), ...env },
		cwd: options.cwd,
		answers: [true, true, true],
		persist: options.persist,
		sessionFile: options.sessionFile,
	});
	if (options.persist) await h.callTool("bash", { command: "true" });
	await h.dispose();
	const notified = (type: string) => h.ui.notifications.filter((n) => n.type === type).map((n) => n.message);
	return {
		errors: notified("error").join("\n"),
		warnings: notified("warning"),
		log: h.ui.notifications.map((n) => n.message).join("\n"),
		shutdowns: h.shutdowns(),
		sessionFile: h.sessionFile,
	};
}

/** The minimum memory each image was last built with, by image name. */
const memories = (double: Double) =>
	Object.fromEntries([...double.images.values()].map((i) => [i.name, i.versions.at(-1)!.input.resources?.map((r) => r.minimumMemoryInMiB)]));

test("a profile's memoryMiB sets the image's minimum memory, and profiles sharing an environment get one image per memory", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const cwd = project(
		{ small: { adapter: "lambda-microvm", environment: "env" }, large: { adapter: "lambda-microvm", environment: "env", memoryMiB: 8192 }, tiny: { adapter: "lambda-microvm", environment: "env", memoryMiB: 1024 } },
		{ default: "small" },
	);
	const config = configDir();
	assert.equal((await session(double, {}, { cwd, config })).errors, "");
	assert.equal((await session(double, { PI_SBX_PROFILE: "large" }, { cwd, config })).errors, "");
	assert.equal((await session(double, { PI_SBX_PROFILE: "tiny" }, { cwd, config })).errors, "");
	assert.deepEqual(Object.values(memories(double)).sort(), [[1024], [2048], [8192]]);
	const [small, large, tiny] = [...double.images.keys()];
	assert.match(small, /-arm64-2048$/);
	assert.match(large, /-arm64-8192$/);
	assert.match(tiny, /-arm64-1024$/);
	assert.ok(large.length <= 64);
});

test("the implicit profile, an ad hoc --adapter lambda-microvm and a profile without memoryMiB are 2048 MiB", async () => {
	const implicit = lambdaMicrovmsMemoryDouble();
	assert.equal((await session(implicit, { PI_SBX_ADAPTER: "lambda-microvm" })).errors, "");
	assert.deepEqual(Object.values(memories(implicit)), [[2048]]);

	const adHoc = lambdaMicrovmsMemoryDouble();
	const cwd = project({ android: { adapter: "lambda-microvm", environment: "env", memoryMiB: 4096 } });
	assert.equal((await session(adHoc, { PI_SBX_ADAPTER: "lambda-microvm" }, { cwd })).errors, "");
	assert.deepEqual(Object.values(memories(adHoc)), [[2048]]);

	const plain = lambdaMicrovmsMemoryDouble();
	assert.equal((await session(plain, {}, { cwd: project({ p: { adapter: "lambda-microvm", environment: "env" } }) })).errors, "");
	assert.deepEqual(Object.values(memories(plain)), [[2048]]);
});

test("a memoryMiB other than 1024, 2048, 4096 or 8192, or one on another adapter's profile, keeps the session from opening", async () => {
	const accepted = /invalid project config .*profile "p": "memoryMiB" must be one of 1024, 2048, 4096, 8192, got /;
	for (const [profile, why] of [
		...[3000, 512, 6144, 16384, "4096"].map((memoryMiB) => [{ adapter: "lambda-microvm", environment: "env", memoryMiB }, accepted] as const),
		[{ adapter: "docker", environment: "env", memoryMiB: 4096 }, /invalid project config .*profile "p": "memoryMiB" is for the lambda-microvm adapter only/],
	] as const) {
		const double = lambdaMicrovmsMemoryDouble();
		const opened = await session(double, {}, { cwd: project({ p: profile }) });
		assert.match(opened.errors, why, JSON.stringify(profile));
		assert.equal(opened.shutdowns, 1);
		assert.equal(double.images.size, 0);
	}
});

test("resuming a session keeps its Sandbox, with no notice, after the profile's memory changed", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const config = configDir();
	const cwd = project({ android: { adapter: "lambda-microvm", environment: "env" } });
	const first = await session(double, {}, { cwd, config, persist: true });
	assert.equal(first.errors, "");
	writeFileSync(join(cwd, ".pi-sbx/config.json"), JSON.stringify({ profiles: { android: { adapter: "lambda-microvm", environment: "env", memoryMiB: 8192 } } }));
	const resumed = await session(double, {}, { cwd, config, sessionFile: first.sessionFile });
	assert.equal(resumed.errors, "");
	assert.deepEqual(resumed.warnings, []);
	assert.match(resumed.log, /reattached microvm-1/);
	assert.equal(double.vms.size, 1);
	assert.deepEqual(Object.values(memories(double)), [[2048]]);
});

const HOUR = 60 * 60_000;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the status line shows a 4096 MiB Sandbox's Cost estimate for 2 vCPUs and 4 GB", async () => {
	mock.timers.enable({ apis: ["Date", "setInterval"] });
	try {
		const double = lambdaMicrovmsMemoryDouble();
		const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
		const h = await startSeam1({
			extensions: [createExtension({ "lambda-microvm": adapter })],
			env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: configDir() },
			cwd: project({ android: { adapter: "lambda-microvm", environment: "env", memoryMiB: 4096 } }),
			answers: [true, true],
		});
		try {
			await settle();
			mock.timers.tick(HOUR);
			await settle();
			for (let i = 0; i < 20 && !/\$0\.26/.test(h.ui.statuses.get(STATUS_KEY) ?? ""); i++) await settle();
			// An hour on arm64: 3600 s × (2 vCPUs + 4 GB) plus the start's 4 GB snapshot read, about $0.258 (2048 MiB: $0.129).
			assert.equal(h.ui.statuses.get(STATUS_KEY), "sbx · android (lambda-microvm) · running · ~$0.26");
		} finally {
			await h.dispose();
		}
	} finally {
		mock.timers.reset();
	}
});

/** The Cost estimates of MicroVMs an hour old, one per image settings, asked of an adapter with no profile in context, as `pi-sbx prune` does. */
async function costsWithoutProfile(double: Double, settings: ImageSettings[]) {
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const dir = tempDir("env");
	writeFileSync(join(dir, "Dockerfile"), "FROM alpine:3.22\n");
	mock.timers.enable({ apis: ["Date"] });
	try {
		const ids: string[] = [];
		for (const image of settings) ids.push(await adapter.create(await adapter.ensureImage({ dir }, environmentKey({ dir }, "lambda-microvm", image), () => {}, { image })));
		mock.timers.tick(HOUR);
		const costs: number[] = [];
		for (const id of ids) costs.push((await adapter.costEstimate!(id))!);
		return costs;
	} finally {
		mock.timers.reset();
	}
}

const SIZES: ImageSettings[] = [
	{ architecture: "arm64", memoryMiB: 2048 },
	{ architecture: "arm64", memoryMiB: 4096 },
	{ architecture: "arm64", memoryMiB: 8192 },
	{ architecture: "x86_64", memoryMiB: 4096 },
];
// An hour at the us-east-1 list prices, plus one start's snapshot read of the baseline memory, worked out by hand.
const HOUR_COSTS = [0.1291936198, 0.2583872396, 0.5167744792, 0.3035665196];

for (const [what, options] of [
	["from its image", {}],
	["from its image's name when the image lookup does not give it", { imageSettingsHidden: true }],
] as const) {
	test(`each Sandbox's Cost estimate uses its own memory, vCPUs and snapshot size without a profile, ${what}`, async () => {
		const costs = await costsWithoutProfile(lambdaMicrovmsMemoryDouble(options), SIZES);
		costs.forEach((cost, i) => assert.ok(Math.abs(cost - HOUR_COSTS[i]) < 1e-9, `${JSON.stringify(SIZES[i])}: ${cost}`));
	});
}
