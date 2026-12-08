// Consent for privileged or remote adapters chosen by the project config (#41, ADR-0007), and for a lambda-microvm size
// above the baseline (#89).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

type Adapters = Record<"docker" | "docker-dind" | "daytona" | "lambda-microvm", TempDirAdapter>;

const doubles = (): Adapters => ({
	docker: createTempDirAdapter("docker"),
	"docker-dind": createTempDirAdapter("docker-dind"),
	daytona: createTempDirAdapter("daytona"),
	"lambda-microvm": createTempDirAdapter("lambda-microvm"),
});

/** A repository whose `.pi-sbx/config.json` declares one profile per adapter, and lambda-microvm ones per size, `default` the default one. */
function repository(defaultProfile: string, sizes: Record<string, number> = {}): string {
	const cwd = tempDir("repo");
	const files: Record<string, string> = {
		".pi-sbx/config.json": JSON.stringify({
			default: defaultProfile,
			profiles: {
				local: { adapter: "docker" },
				dind: { adapter: "docker-dind" },
				remote: { adapter: "daytona" },
				microvm: { adapter: "lambda-microvm" },
				...Object.fromEntries(Object.entries(sizes).map(([name, memoryMiB]) => [name, { adapter: "lambda-microvm", memoryMiB }])),
			},
		}),
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	return cwd;
}

/** Opens a sandbox-mode session in `cwd` with scripted `answers`, the shared user config dir `config` and `env`. */
async function open(
	adapters: Adapters,
	cwd: string,
	config: string,
	options: { answers?: boolean[]; env?: Record<string, string>; ui?: boolean; sessionFile?: string; resumable?: boolean } = {},
) {
	const failureFile = join(tempDir("failure"), "failure");
	const h = await startSeam1({
		extensions: [createExtension(adapters)],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config, PI_SBX_FAILURE_FILE: failureFile, ...options.env },
		cwd,
		ui: options.ui,
		answers: options.answers,
		persist: true,
		sessionFile: options.sessionFile,
	});
	// A persisted session is written, with its Sandbox to resume, once it has an entry to keep.
	if (options.resumable) await h.callTool("bash", { command: "true" });
	await h.dispose();
	const failure = existsSync(failureFile) ? readFileSync(failureFile, "utf8") : undefined;
	return { prompts: h.ui.prompts, status: h.ui.statuses.get("pi-sbx"), shutdowns: h.shutdowns(), failure, sessionFile: h.sessionFile! };
}

const created = async (adapters: Adapters) => (await Promise.all(Object.values(adapters).map((a) => a.list()))).flat();

test("a project profile with docker-dind asks first; refusing does not open the session, creates nothing and is recorded", async () => {
	const adapters = doubles();
	const cwd = repository("dind");
	const config = tempDir("config");
	const refused = await open(adapters, cwd, config, { answers: [false] });
	assert.equal(refused.prompts.length, 1);
	assert.match(refused.prompts[0], /docker-dind/);
	assert.match(refused.failure ?? "", /session does not open: .*refused.*docker-dind/);
	assert.equal(refused.shutdowns, 1);
	assert.deepEqual(await created(adapters), []);
	assert.deepEqual(adapters["docker-dind"].images, []);

	const again = await open(adapters, cwd, config, { answers: [true] });
	assert.deepEqual(again.prompts, [], "the refusal is recorded");
	assert.match(again.failure ?? "", /refused/);
	assert.deepEqual(await created(adapters), []);
});

test("an accepted adapter is not asked again for that repository; another adapter or repository asks, by default or -P", async () => {
	const adapters = doubles();
	const cwd = repository("dind");
	const config = tempDir("config");
	const accepted = await open(adapters, cwd, config, { answers: [true] });
	assert.equal(accepted.prompts.length, 1);
	assert.equal(accepted.failure, undefined);
	assert.equal((await adapters["docker-dind"].list()).length, 1);

	assert.deepEqual((await open(adapters, cwd, config)).prompts, [], "the acceptance is recorded");
	assert.deepEqual((await open(adapters, cwd, config, { env: { PI_SBX_PROFILE: "dind" } })).prompts, []);

	const remote = await open(adapters, cwd, config, { answers: [true], env: { PI_SBX_PROFILE: "remote" } });
	assert.equal(remote.prompts.length, 1);
	assert.match(remote.prompts[0], /daytona/);

	const other = await open(adapters, repository("dind"), config, { answers: [true] });
	assert.equal(other.prompts.length, 1, "another repository asks");
});

test("a typed --adapter and a project's docker never ask", async () => {
	const adapters = doubles();
	const config = tempDir("config");
	const typed = await open(adapters, repository("local"), config, { env: { PI_SBX_ADAPTER: "daytona" } });
	assert.deepEqual(typed.prompts, []);
	assert.equal(typed.failure, undefined);
	const docker = await open(adapters, repository("local"), config);
	assert.deepEqual(docker.prompts, []);
	assert.equal(docker.failure, undefined);
});

test("without an interactive UI and no saved decision, the session does not open and says how to allow the adapter", async () => {
	const adapters = doubles();
	const config = tempDir("config");
	const opened = await open(adapters, repository("remote"), config, { ui: false });
	assert.match(opened.failure ?? "", /session does not open: .*daytona.*needs your consent: run pi-sbx interactively.*"adapter:daytona": true.*consent\.json/);
	assert.deepEqual(await created(adapters), []);
});

test("resuming a session asks for the adapter again when no decision is saved, before reattaching", async () => {
	const adapters = doubles();
	const cwd = repository("dind");
	const first = await open(adapters, cwd, tempDir("config"), { answers: [true] });
	assert.equal(first.failure, undefined);
	const [sandbox] = await adapters["docker-dind"].list();

	const refused = await open(adapters, cwd, tempDir("config"), { answers: [false], sessionFile: first.sessionFile });
	assert.equal(refused.prompts.length, 1);
	assert.match(refused.prompts[0], /docker-dind/);
	assert.match(refused.failure ?? "", /session does not open: .*refused.*docker-dind/);
	assert.doesNotMatch(refused.status ?? "", /running/);
	assert.deepEqual(await adapters["docker-dind"].list(), [sandbox], "nothing new is created");
});

test("a consent file that is not an object of objects is an invalid consent file, not a crash", async () => {
	for (const content of ["null", "[]", '{"/repo": true}', '{"/repo": {"adapter:daytona": "yes"}}']) {
		const config = tempDir("config");
		writeFileSync(join(config, "consent.json"), content);
		const opened = await open(doubles(), repository("remote"), config, { answers: [true] });
		assert.match(opened.failure ?? "", /session does not open: invalid consent file .*consent\.json/, content);
	}
});

const SIZES = { medium: 4096, large: 8192 };

test("a lambda-microvm profile above 2048 MiB asks for its size, showing its multiple of the baseline price, when it creates a Sandbox; saved, never on reattach", async () => {
	const adapters = doubles();
	const cwd = repository("large", SIZES);
	const config = tempDir("config");
	const first = await open(adapters, cwd, config, { answers: [true, true], resumable: true });
	assert.equal(first.failure, undefined);
	assert.equal(first.prompts.length, 2);
	assert.match(first.prompts[1], /8192 MiB .*4 vCPUs.*4x the baseline price/);
	const saved = JSON.parse(readFileSync(join(config, "consent.json"), "utf8"));
	assert.equal(Object.values(saved).some((d: any) => d["size:lambda-microvm:8192"] === true), true, JSON.stringify(saved));
	assert.deepEqual((await open(adapters, cwd, config)).prompts, [], "the answer is saved");

	// Another user config: the adapter is asked again, the size is not, as the Sandbox exists.
	const resumed = await open(adapters, cwd, tempDir("config"), { answers: [true], sessionFile: first.sessionFile });
	assert.equal(resumed.failure, undefined);
	assert.equal(resumed.prompts.length, 1);
	assert.match(resumed.prompts[0], /lambda-microvm adapter/);
	assert.equal((await adapters["lambda-microvm"].list()).length, 2);
});

test("the baseline size asks nothing beyond the adapter", async () => {
	const opened = await open(doubles(), repository("microvm", SIZES), tempDir("config"), { answers: [true] });
	assert.equal(opened.failure, undefined);
	assert.equal(opened.prompts.length, 1);
	assert.match(opened.prompts[0], /lambda-microvm adapter/);
});

test("an allowed size covers smaller ones; a larger size asks again", async () => {
	const adapters = doubles();
	const config = tempDir("config");
	const cwd = repository("large", SIZES);
	assert.equal((await open(adapters, cwd, config, { answers: [true, true] })).failure, undefined);
	assert.deepEqual((await open(adapters, cwd, config, { env: { PI_SBX_PROFILE: "medium" } })).prompts, []);

	const other = repository("medium", SIZES);
	const medium = await open(adapters, other, config, { answers: [true, true] });
	assert.equal(medium.prompts.length, 2);
	assert.match(medium.prompts[1], /4096 MiB .*2 vCPUs.*2x the baseline price/);
	const large = await open(adapters, other, config, { answers: [true], env: { PI_SBX_PROFILE: "large" } });
	assert.equal(large.prompts.length, 1);
	assert.match(large.prompts[0], /8192 MiB/);
	assert.equal(large.failure, undefined);
});

test("refusing the size, or no interactive UI and no saved answer, does not open the session and creates nothing", async () => {
	const adapters = doubles();
	const refused = await open(adapters, repository("large", SIZES), tempDir("config"), { answers: [true, false] });
	assert.match(refused.failure ?? "", /session does not open: .*refused .*8192 MiB/);
	assert.equal(refused.shutdowns, 1);

	const config = tempDir("config");
	const cwd = repository("large", SIZES);
	assert.equal((await open(adapters, cwd, config, { answers: [true, false] })).prompts.length, 2);
	writeFileSync(join(config, "consent.json"), readFileSync(join(config, "consent.json"), "utf8").replace('"size:lambda-microvm:8192": false', '"size:lambda-microvm:4096": true'));
	const noUi = await open(adapters, cwd, config, { ui: false });
	assert.match(noUi.failure ?? "", /session does not open: .*8192 MiB.*needs your consent: run pi-sbx interactively.*"size:lambda-microvm:8192": true.*consent\.json/);
	assert.deepEqual(await created(adapters), []);
	assert.deepEqual(adapters["lambda-microvm"].images, []);
});
