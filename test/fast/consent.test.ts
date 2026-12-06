// Consent for privileged or remote adapters chosen by the project config (#41, ADR-0007).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

type Adapters = Record<"docker" | "docker-dind" | "daytona", TempDirAdapter>;

const doubles = (): Adapters => ({
	docker: createTempDirAdapter("docker"),
	"docker-dind": createTempDirAdapter("docker-dind"),
	daytona: createTempDirAdapter("daytona"),
});

/** A repository whose `.pi-sbx/config.json` declares one profile per adapter, `default` the default one. */
function repository(defaultProfile: string): string {
	const cwd = tempDir("repo");
	const files: Record<string, string> = {
		".pi-sbx/config.json": JSON.stringify({
			default: defaultProfile,
			profiles: { local: { adapter: "docker" }, dind: { adapter: "docker-dind" }, remote: { adapter: "daytona" } },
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
	options: { answers?: boolean[]; env?: Record<string, string>; ui?: boolean; sessionFile?: string } = {},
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
