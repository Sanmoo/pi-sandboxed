// The project's `carry` and `postCopy` (#42): merged with the user config's, the project `carry` only with consent.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** A repository (see `makeRepo`) whose `.pi-sbx/config.json` has one `double` profile plus `project`. */
function repository(project: Record<string, unknown>): string {
	const cwd = tempDir("repo");
	makeRepo(cwd);
	writeProject(cwd, project);
	return cwd;
}

function writeProject(cwd: string, project: Record<string, unknown>) {
	mkdirSync(join(cwd, ".pi-sbx"), { recursive: true });
	writeFileSync(join(cwd, ".pi-sbx", "config.json"), JSON.stringify({ profiles: { local: { adapter: "double" } }, ...project }));
}

/** A user config dir holding the repository's GitHub token and `config`. */
function userConfig(config: Record<string, unknown> = {}): string {
	const dir = githubConfigDir(TOKEN, "app");
	writeFileSync(join(dir, "config.json"), JSON.stringify(config));
	return dir;
}

interface OpenOptions {
	answers?: boolean[];
	ui?: boolean;
	persist?: boolean;
	sessionFile?: string;
	/** `-P` (PI_SBX_PROFILE) or `--adapter` (PI_SBX_ADAPTER). */
	env?: Record<string, string>;
	/** Runs in the open session, e.g. to make Pi write its session file. */
	during?: (h: Awaited<ReturnType<typeof startSeam1>>) => Promise<unknown>;
}

async function open(adapter: TempDirAdapter, cwd: string, config: string, options: OpenOptions = {}) {
	const failureFile = join(tempDir("failure"), "failure");
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config, PI_SBX_FAILURE_FILE: failureFile, ...options.env },
		cwd,
		ui: options.ui,
		answers: options.answers,
		persist: options.persist,
		sessionFile: options.sessionFile,
	});
	await options.during?.(h);
	await h.dispose();
	return {
		prompts: h.ui.prompts,
		log: h.ui.notifications,
		failure: existsSync(failureFile) ? readFileSync(failureFile, "utf8") : undefined,
		sessionFile: h.sessionFile,
	};
}

const lines = (log: { message: string }[]) => log.map((n) => n.message).join("\n");

test("global and project carry both enter a new Sandbox, once each; global postCopy runs before the project's, each logged", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ carry: [".codegraph", ".env"], postCopy: "echo project >> order" });
	const config = userConfig({ carry: [".codegraph"], postCopy: "echo global >> order" });
	const opened = await open(adapter, cwd, config, { answers: [true] });
	assert.equal(opened.failure, undefined);
	const ws = adapter.hostPath("sbx-1", "workspace");
	assert.equal(readFileSync(join(ws, ".codegraph/codegraph.db"), "utf8"), "index\n");
	assert.equal(readFileSync(join(ws, ".env"), "utf8"), "SECRET=1\n");
	assert.equal(readFileSync(join(ws, "order"), "utf8"), "global\nproject\n");
	const log = lines(opened.log);
	assert.match(log, /extra paths: \.codegraph, \.env$/m, "a repeated path enters once");
	assert.match(log, /post-copy: echo global >> order: ok/);
	assert.match(log, /post-copy: echo project >> order: ok/);
});

test("a failing global or project postCopy is only a warning, and the next one still runs", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ postCopy: "echo project > ran; exit 4" });
	const opened = await open(adapter, cwd, userConfig({ postCopy: "echo boom; exit 3" }));
	assert.equal(opened.failure, undefined);
	const warnings = opened.log.filter((n) => n.type === "warning").map((n) => n.message);
	assert.equal(warnings.length, 2, warnings.join("\n"));
	assert.match(warnings[0], /post-copy: echo boom; exit 3: failed \(exit 3\).*boom/s);
	assert.match(warnings[1], /post-copy: echo project > ran; exit 4: failed \(exit 4\)/);
	assert.equal(readFileSync(join(adapter.hostPath("sbx-1", "workspace"), "ran"), "utf8"), "project\n");
});

test("the project carry asks, showing the list; an accepted list is not asked again, a list with a new path is", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ carry: [".env"] });
	const config = userConfig();
	const first = await open(adapter, cwd, config, { answers: [true] });
	assert.equal(first.prompts.length, 1);
	assert.match(first.prompts[0], /carry.*\.env/);

	assert.deepEqual((await open(adapter, cwd, config)).prompts, [], "the same list is not asked again");

	writeProject(cwd, { carry: [".env", ".codegraph"] });
	const grown = await open(adapter, cwd, config, { answers: [true] });
	assert.equal(grown.prompts.length, 1, "a list with a new path asks again");
	assert.match(grown.prompts[0], /\.codegraph.*\.env|\.env.*\.codegraph/);
	assert.equal(grown.failure, undefined);
});

test("a list that only loses paths from an accepted one is not asked again", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ carry: [".env", ".codegraph"] });
	const config = userConfig();
	assert.equal((await open(adapter, cwd, config, { answers: [true] })).prompts.length, 1);

	writeProject(cwd, { carry: [".codegraph"] });
	const shrunk = await open(adapter, cwd, config);
	assert.deepEqual(shrunk.prompts, []);
	assert.equal(shrunk.failure, undefined);
});

test("refusing the project carry does not open the session, creates nothing and is recorded", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ carry: [".env"] });
	const config = userConfig();
	const refused = await open(adapter, cwd, config, { answers: [false] });
	assert.match(refused.failure ?? "", /session does not open: .*refused.*\.env/);
	assert.deepEqual(await adapter.list(), []);
	const again = await open(adapter, cwd, config, { answers: [true] });
	assert.deepEqual(again.prompts, []);
	assert.match(again.failure ?? "", /refused/);
	assert.deepEqual(await adapter.list(), []);
});

test("without an interactive UI and no saved decision, the project carry keeps the session from opening", async () => {
	const adapter = createTempDirAdapter();
	const opened = await open(adapter, repository({ carry: [".env"] }), userConfig(), { ui: false });
	assert.match(opened.failure ?? "", /session does not open: .*\.env.*needs your consent: run pi-sbx interactively/);
	assert.deepEqual(await adapter.list(), []);
});

test("a project without carry does not ask; a resumed session neither copies nor runs postCopy", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository({ postCopy: "echo ran >> ran" });
	const config = userConfig();
	const first = await open(adapter, cwd, config, { persist: true, during: (h) => h.callTool("bash", { command: "true" }) });
	assert.deepEqual(first.prompts, []);
	assert.equal(first.failure, undefined);
	const resumed = await open(adapter, cwd, config, { persist: true, sessionFile: first.sessionFile });
	assert.equal(resumed.failure, undefined);
	assert.doesNotMatch(lines(resumed.log), /checkout|post-copy/);
	assert.equal(readFileSync(join(adapter.hostPath("sbx-1", "workspace"), "ran"), "utf8"), "ran\n");
});

test("a project carry or postCopy of the wrong type is a clear error", async () => {
	const carry = await open(createTempDirAdapter(), repository({ carry: ".env" }), userConfig());
	assert.match(carry.failure ?? "", /invalid project config .*"carry" must be a list of paths/);
	const postCopy = await open(createTempDirAdapter(), repository({ postCopy: ["npm ci"] }), userConfig());
	assert.match(postCopy.failure ?? "", /invalid project config .*"postCopy" must be a command string/);
});

/** Two `double` profiles: `local` without carry/postCopy, and the default `fast` with `profile` (its own keys). */
const withProfile = (project: Record<string, unknown>, profile: Record<string, unknown>) => ({
	default: "fast",
	...project,
	profiles: { local: { adapter: "double" }, fast: { adapter: "double", ...profile } },
});

test("a profile carry enters with the project and user carry, each once; its postCopy replaces the project's, after the user's", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository(
		withProfile({ carry: [".codegraph"], postCopy: "echo project >> order" }, { carry: ["node_modules", ".codegraph"], postCopy: "echo profile >> order" }),
	);
	const opened = await open(adapter, cwd, userConfig({ carry: [".env"], postCopy: "echo global >> order" }), { answers: [true] });
	assert.equal(opened.failure, undefined);
	const ws = adapter.hostPath("sbx-1", "workspace");
	assert.equal(readFileSync(join(ws, "node_modules/dep/index.js"), "utf8"), "x\n");
	assert.equal(readFileSync(join(ws, ".codegraph/codegraph.db"), "utf8"), "index\n");
	assert.equal(readFileSync(join(ws, ".env"), "utf8"), "SECRET=1\n");
	assert.equal(readFileSync(join(ws, "order"), "utf8"), "global\nprofile\n");
	assert.match(lines(opened.log), /extra paths: \.env, \.codegraph, node_modules$/m);
	assert.equal(opened.prompts.length, 1);
	assert.match(opened.prompts[0], /\.codegraph, node_modules/, "consent shows the combined project and profile list");
});

test('a profile postCopy of "" runs only the user\'s; a profile without the keys keeps the project\'s', async () => {
	const config = userConfig({ postCopy: "echo global >> order" });
	const cwd = repository(withProfile({ postCopy: "echo project >> order" }, { postCopy: "" }));
	const empty = createTempDirAdapter();
	assert.equal((await open(empty, cwd, config)).failure, undefined);
	assert.equal(readFileSync(join(empty.hostPath("sbx-1", "workspace"), "order"), "utf8"), "global\n");

	const plain = createTempDirAdapter();
	assert.equal((await open(plain, cwd, config, { env: { PI_SBX_PROFILE: "local" } })).failure, undefined);
	assert.equal(readFileSync(join(plain.hostPath("sbx-1", "workspace"), "order"), "utf8"), "global\nproject\n");
});

test("a profile carry with a new path asks again; a profile within an allowed list does not", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository(withProfile({ carry: [".env"] }, { carry: ["node_modules"] }));
	const config = userConfig();
	assert.equal((await open(adapter, cwd, config, { env: { PI_SBX_PROFILE: "local" }, answers: [true] })).prompts.length, 1);
	const fast = await open(adapter, cwd, config, { answers: [true] });
	assert.equal(fast.prompts.length, 1, "node_modules was never allowed");
	assert.equal(fast.failure, undefined);
	assert.deepEqual((await open(adapter, cwd, config, { env: { PI_SBX_PROFILE: "local" } })).prompts, [], "a subset of an allowed list");
});

test("an ad hoc --adapter gets only the top-level carry and postCopy", async () => {
	const adapter = createTempDirAdapter();
	const cwd = repository(withProfile({ postCopy: "echo project >> order" }, { carry: ["node_modules"], postCopy: "echo profile >> order" }));
	const opened = await open(adapter, cwd, userConfig(), { env: { PI_SBX_ADAPTER: "double" } });
	assert.equal(opened.failure, undefined);
	assert.deepEqual(opened.prompts, []);
	const ws = adapter.hostPath("sbx-1", "workspace");
	assert.equal(existsSync(join(ws, "node_modules")), false);
	assert.equal(readFileSync(join(ws, "order"), "utf8"), "project\n");
});

test("a profile carry or postCopy of the wrong type is an invalid-config error naming the profile", async () => {
	const carry = await open(createTempDirAdapter(), repository(withProfile({}, { carry: "node_modules" })), userConfig());
	assert.match(carry.failure ?? "", /invalid project config .*profile "fast": "carry" must be a list of paths/);
	const postCopy = await open(createTempDirAdapter(), repository(withProfile({}, { postCopy: ["npm ci"] })), userConfig());
	assert.match(postCopy.failure ?? "", /invalid project config .*profile "fast": "postCopy" must be a command string/);
});
