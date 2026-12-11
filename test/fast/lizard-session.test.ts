// Sessions with `--adapter lizard` (Seam 1), over the in-memory double of the Lizard API client and the real runner.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createLizardAdapter } from "../../src/adapters/lizard.ts";
import type { LizardConfig } from "../../src/config.ts";
import { createExtension } from "../../src/index.ts";
import { lizardMemoryDouble } from "../helpers/lizard-memory.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LizardConfig = { projectId: "proj-1", region: "us-east-1" };

/** A user config dir holding `config`. */
function configDir(config: object = { lizard: CONFIG }) {
	const dir = tempDir("config");
	writeFileSync(join(dir, "config.json"), JSON.stringify(config));
	return dir;
}

/** A directory holding `files`, by relative path. */
function repository(files: Record<string, string>) {
	const cwd = tempDir("repo");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	return cwd;
}

/** Opens a sandbox-mode session over `double`, with `env` added. */
function open(
	double: ReturnType<typeof lizardMemoryDouble>,
	config: string,
	options: { env?: Record<string, string | undefined>; cwd?: string; answers?: boolean[] } = {},
) {
	const adapter = createLizardAdapter({ client: double.client, pollMs: 5 });
	return startSeam1({
		extensions: [createExtension({ lizard: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "lizard", PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config, LIZARD_API_KEY: "liz_test", ...options.env },
		cwd: options.cwd,
		answers: options.answers,
	});
}

const errors = (h: Awaited<ReturnType<typeof open>>) =>
	h.ui.notifications
		.filter((n) => n.type === "error")
		.map((n) => n.message)
		.join("\n");

test("a lizard session opens a Sandbox from the environment's snapshot, runs bash, read and write in it, aborts a command and pauses it on close", async () => {
	const double = lizardMemoryDouble();
	const h = await open(double, configDir());
	let id: string;
	try {
		assert.equal(errors(h), "");
		id = [...double.sandboxes.values()].find((s) => s.input.snapshotId)!.id;
		const result = await h.callTool("bash", { command: "echo sbx > marker" });
		assert.equal(result.isError, false, result.text);
		assert.equal(readFileSync(double.hostPath(id, "/workspace/marker"), "utf8"), "sbx\n");
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing written on the host cwd");

		const write = await h.callTool("write", { path: "notes.txt", content: "from the agent\n" });
		assert.equal(write.isError, false, write.text);
		assert.equal(readFileSync(double.hostPath(id, "/workspace/notes.txt"), "utf8"), "from the agent\n");
		const read = await h.callTool("read", { path: "notes.txt" });
		assert.match(read.text, /from the agent/);

		const aborted = await h.callTool("bash", { command: "sleep 1; touch finished", timeout: 0.3 });
		assert.equal(aborted.isError, true, aborted.text);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(existsSync(double.hostPath(id, "/workspace/finished")), false, "the aborted command was killed");
		assert.match(h.ui.statuses.get("pi-sbx") ?? "", /^sbx · lizard · running$/);
		assert.deepEqual(h.networkAttempts, []);
	} finally {
		await h.dispose();
	}
	assert.equal(double.sandboxes.get(id)!.status, "paused");
});

test("without the lizard block or LIZARD_API_KEY the session does not open and says what is missing", async () => {
	const double = lizardMemoryDouble();
	const unset = await open(double, configDir({}));
	await unset.dispose();
	assert.match(errors(unset), /session does not open: .*lizard adapter is not set up: add "lizard": \{"projectId"/);
	const keyless = await open(double, configDir(), { env: { LIZARD_API_KEY: undefined } });
	await keyless.dispose();
	assert.match(errors(keyless), /session does not open: .*LIZARD_API_KEY/);
	assert.deepEqual(double.calls, []);
});

test("a lizard block in the project config is ignored with a warning: the user's is used", async () => {
	const double = lizardMemoryDouble();
	const cwd = repository({ ".pi-sbx/config.json": JSON.stringify({ lizard: { projectId: "theirs", region: "eu-west-lim-a" }, profiles: { remote: { adapter: "lizard" } } }) });
	const h = await open(double, configDir(), { cwd });
	try {
		assert.equal(errors(h), "");
		const warnings = h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);
		assert.equal(warnings.filter((w) => /"lizard".*ignored/.test(w)).length, 1, warnings.join("\n"));
		assert.ok([...double.sandboxes.values()].every((s) => s.input.projectId === CONFIG.projectId && s.input.region === CONFIG.region));
	} finally {
		await h.dispose();
	}
});

test("a project profile choosing lizard asks for consent once, as a remote billed adapter", async () => {
	const double = lizardMemoryDouble();
	const config = configDir();
	const cwd = repository({ ".pi-sbx/config.json": JSON.stringify({ profiles: { remote: { adapter: "lizard" } } }) });
	const first = await open(double, config, { cwd, env: { PI_SBX_ADAPTER: undefined }, answers: [true] });
	await first.dispose();
	assert.equal(errors(first), "");
	assert.equal(first.ui.prompts.length, 1);
	assert.match(first.ui.prompts[0], /lizard/);

	const second = await open(double, config, { cwd, env: { PI_SBX_ADAPTER: undefined } });
	await second.dispose();
	assert.equal(errors(second), "");
	assert.deepEqual(second.ui.prompts, [], "the consent is saved");
});
