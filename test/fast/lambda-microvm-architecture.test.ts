// The architecture of a lambda-microvm Sandbox, chosen by its Sandbox profile (#88), through sessions (Seam 1) over the
// in-memory double of the AWS clients.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { formatCost } from "../../src/adapter.ts";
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

function configDir(config: object = { lambdaMicrovm: CONFIG }) {
	const dir = tempDir("config");
	writeFileSync(join(dir, "config.json"), JSON.stringify(config));
	return dir;
}

function repository(files: Record<string, string>) {
	const cwd = tempDir("repo");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	return cwd;
}

/** A repository whose `.pi-sbx/config.json` declares `profiles`, all on the `env` environment, with consent given. */
const project = (profiles: Record<string, object>, extra: object = {}) =>
	repository({ ".pi-sbx/config.json": JSON.stringify({ ...extra, profiles }), ".pi-sbx/env/Dockerfile": "FROM alpine:3.22\n" });

/** Opens a session over `double` (and a temp-dir `docker` adapter), with `env` added, then closes it. */
async function session(
	double: Double,
	env: Record<string, string | undefined>,
	options: { cwd?: string; config?: string; persist?: boolean; sessionFile?: string } = {},
) {
	const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
	const h = await startSeam1({
		extensions: [createExtension({ "lambda-microvm": adapter, docker: createTempDirAdapter("docker") })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: options.config ?? configDir(), ...env },
		cwd: options.cwd,
		answers: [true, true, true],
		persist: options.persist,
		sessionFile: options.sessionFile,
	});
	// A persisted session is written once it has an entry to keep.
	if (options.persist) await h.callTool("bash", { command: "true" });
	await h.dispose();
	const notified = (type: string) => h.ui.notifications.filter((n) => n.type === type).map((n) => n.message);
	return {
		errors: notified("error").join("\n"),
		warnings: notified("warning"),
		log: h.ui.notifications.map((n) => n.message).join("\n"),
		prompts: h.ui.prompts,
		shutdowns: h.shutdowns(),
		sessionFile: h.sessionFile,
	};
}

/** The CPU architecture each image was last built with, by image name. */
const architectures = (double: Double) =>
	Object.fromEntries([...double.images.values()].map((i) => [i.name, i.versions.at(-1)!.input.cpuConfigurations?.map((c) => c.architecture)]));

test("a profile's architecture chooses the image's CPU configuration, and profiles sharing an environment get one image per architecture", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const cwd = project({ arm: { adapter: "lambda-microvm", environment: "env" }, intel: { adapter: "lambda-microvm", environment: "env", architecture: "x86_64" } }, { default: "arm" });
	const config = configDir();
	assert.equal((await session(double, {}, { cwd, config })).errors, "");
	assert.equal((await session(double, { PI_SBX_PROFILE: "intel" }, { cwd, config })).errors, "");
	const built = Object.values(architectures(double));
	assert.deepEqual(built.sort(), [["ARM_64"], ["X86_64"]]);
	const [arm, intel] = [...double.images.keys()];
	assert.match(arm, /-arm64-2048$/);
	assert.match(intel, /-x86_64-2048$/);
	assert.equal(arm.replace(/-arm64-2048$/, ""), intel.replace(/-x86_64-2048$/, ""), "same Sandbox environment, differing only in architecture");
});

test("the implicit profile and an ad hoc --adapter lambda-microvm are arm64, whatever the default profile chooses", async () => {
	const implicit = lambdaMicrovmsMemoryDouble();
	assert.equal((await session(implicit, { PI_SBX_ADAPTER: "lambda-microvm" })).errors, "");
	assert.deepEqual(Object.values(architectures(implicit)), [["ARM_64"]]);

	const adHoc = lambdaMicrovmsMemoryDouble();
	const cwd = project({ android: { adapter: "lambda-microvm", environment: "env", architecture: "x86_64" } });
	assert.equal((await session(adHoc, { PI_SBX_ADAPTER: "lambda-microvm" }, { cwd })).errors, "");
	assert.deepEqual(Object.values(architectures(adHoc)), [["ARM_64"]]);
});

test("a leftover lambdaMicrovm.architecture in the user config is ignored, with a warning only when the adapter is lambda-microvm", async () => {
	const config = configDir({ lambdaMicrovm: { ...CONFIG, architecture: "x86_64" } });
	const double = lambdaMicrovmsMemoryDouble();
	const microvm = await session(double, { PI_SBX_ADAPTER: "lambda-microvm" }, { config });
	assert.equal(microvm.errors, "");
	assert.deepEqual(Object.values(architectures(double)), [["ARM_64"]]);
	const warned = microvm.warnings.filter((w) => /lambdaMicrovm\.architecture.*ignored.*profile/.test(w));
	assert.equal(warned.length, 1, microvm.warnings.join("\n"));

	const docker = await session(lambdaMicrovmsMemoryDouble(), { PI_SBX_ADAPTER: "docker" }, { config });
	assert.equal(docker.errors, "");
	assert.deepEqual(docker.warnings.filter((w) => /architecture/.test(w)), []);
});

test("an architecture other than arm64 or x86_64, or one on another adapter's profile, keeps the session from opening", async () => {
	for (const [profile, why] of [
		[{ adapter: "lambda-microvm", environment: "env", architecture: "amd64" }, /invalid project config .*profile "p": "architecture" must be arm64 or x86_64, got "amd64"/],
		[{ adapter: "docker", environment: "env", architecture: "x86_64" }, /invalid project config .*profile "p": "architecture" is for the lambda-microvm adapter only/],
	] as const) {
		const double = lambdaMicrovmsMemoryDouble();
		const opened = await session(double, {}, { cwd: project({ p: profile }) });
		assert.match(opened.errors, why);
		assert.equal(opened.shutdowns, 1);
		assert.equal(double.images.size, 0);
	}
});

test("choosing x86_64 asks no consent beyond the adapter's", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const opened = await session(double, {}, { cwd: project({ android: { adapter: "lambda-microvm", environment: "env", architecture: "x86_64" } }) });
	assert.equal(opened.errors, "");
	assert.equal(opened.prompts.length, 1);
	assert.match(opened.prompts[0], /lambda-microvm adapter/);
});

test("resuming a session keeps its Sandbox, with no notice, after the profile's architecture changed", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const config = configDir();
	const cwd = project({ android: { adapter: "lambda-microvm", environment: "env" } });
	const first = await session(double, {}, { cwd, config, persist: true });
	assert.equal(first.errors, "");
	writeFileSync(join(cwd, ".pi-sbx/config.json"), JSON.stringify({ profiles: { android: { adapter: "lambda-microvm", environment: "env", architecture: "x86_64" } } }));
	const resumed = await session(double, {}, { cwd, config, sessionFile: first.sessionFile });
	assert.equal(resumed.errors, "");
	assert.deepEqual(resumed.warnings, []);
	assert.match(resumed.log, /reattached microvm-1/);
	assert.equal(double.vms.size, 1);
	assert.deepEqual(Object.values(architectures(double)), [["ARM_64"]]);
});

const HOUR = 60 * 60_000;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the status line shows an x86_64 Sandbox's Cost estimate at the x86_64 list price", async () => {
	mock.timers.enable({ apis: ["Date", "setInterval"] });
	try {
		const double = lambdaMicrovmsMemoryDouble();
		const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
		const h = await startSeam1({
			extensions: [createExtension({ "lambda-microvm": adapter })],
			env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: configDir() },
			cwd: project({ android: { adapter: "lambda-microvm", environment: "env", architecture: "x86_64" } }),
			answers: [true],
		});
		try {
			await settle();
			mock.timers.tick(HOUR);
			await settle();
			for (let i = 0; i < 20 && !/\$0\.15/.test(h.ui.statuses.get(STATUS_KEY) ?? ""); i++) await settle();
			// An hour on x86_64: 3600 s × (1 vCPU + 2 GB) plus the start's snapshot read, about $0.152 (arm64: $0.129).
			assert.equal(h.ui.statuses.get(STATUS_KEY), "sbx · android (lambda-microvm) · running · ~$0.15");
		} finally {
			await h.dispose();
		}
	} finally {
		mock.timers.reset();
	}
});

/**
 * The Cost estimates (twice each) of two MicroVMs an hour old, one per architecture, asked of an adapter with no profile
 * in context, as `pi-sbx prune` does.
 */
async function costsWithoutProfile(double: Double) {
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const dir = repository({ Dockerfile: "FROM alpine:3.22\n" });
	mock.timers.enable({ apis: ["Date"] });
	try {
		const ids: Record<string, string> = {};
		for (const architecture of ["arm64", "x86_64"] as const) {
			const image = { architecture, memoryMiB: 2048 } as const;
			ids[architecture] = await adapter.create(await adapter.ensureImage({ dir }, environmentKey({ dir }, "lambda-microvm", image), () => {}, { image }));
		}
		mock.timers.tick(HOUR);
		const costs: Record<string, string> = {};
		for (let round = 0; round < 2; round++) for (const [architecture, id] of Object.entries(ids)) costs[architecture] = formatCost((await adapter.costEstimate!(id))!);
		return costs;
	} finally {
		mock.timers.reset();
	}
}

test("each Sandbox's Cost estimate is at its own architecture's list price without a profile, fetching each architecture's prices once", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	assert.deepEqual(await costsWithoutProfile(double), { arm64: "~$0.13", x86_64: "~$0.15" });
	const groups = double.calls.filter(([method]) => method === "getProducts").map(([, input]: [string, any]) => input.Filters.find((f: any) => f.Field === "group").Value);
	// Two compute prices per architecture and the two shared snapshot prices, asked in the first round only.
	assert.equal(groups.length, 6, groups.join(", "));
	assert.ok(groups.includes("AWS-Lambda-MicroVM-vCPU-Second") && groups.includes("AWS-Lambda-MicroVM-vCPU-Second-ARM"), groups.join(", "));
});

test("when the image lookup does not give the architecture, the Cost estimate takes it from the image's name", async () => {
	assert.deepEqual(await costsWithoutProfile(lambdaMicrovmsMemoryDouble({ imageSettingsHidden: true })), { arm64: "~$0.13", x86_64: "~$0.15" });
});
