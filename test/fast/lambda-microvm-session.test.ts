// Sessions with `--adapter lambda-microvm` (Seam 1), over the in-memory double of the AWS clients.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createLambdaMicrovmAdapter } from "../../src/adapters/lambda-microvm.ts";
import type { LambdaMicrovmConfig } from "../../src/config.ts";
import { createExtension } from "../../src/index.ts";
import { prune } from "../../src/lifecycle.ts";
import { lambdaMicrovmsMemoryDouble } from "../helpers/lambda-microvms-memory.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LambdaMicrovmConfig = {
	region: "us-east-1",
	bucket: "pi-sbx-123456789012-us-east-1",
	buildRoleArn: "arn:aws:iam::123456789012:role/pi-sbx-microvm-build",
	architecture: "arm64",
};

/** A user config dir holding `config`. */
function configDir(config: object = { lambdaMicrovm: CONFIG }) {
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
	double: ReturnType<typeof lambdaMicrovmsMemoryDouble>,
	config: string,
	options: { env?: Record<string, string | undefined>; cwd?: string; answers?: boolean[]; persist?: boolean; sessionFile?: string } = {},
) {
	const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
	return startSeam1({
		extensions: [createExtension({ "lambda-microvm": adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "lambda-microvm", PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config, ...options.env },
		cwd: options.cwd,
		answers: options.answers,
		persist: options.persist,
		sessionFile: options.sessionFile,
	});
}

const errors = (h: Awaited<ReturnType<typeof open>>) =>
	h.ui.notifications
		.filter((n) => n.type === "error")
		.map((n) => n.message)
		.join("\n");

test("a lambda-microvm session opens a MicroVM from a tagged image, runs bash in it and suspends it on close", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const h = await open(double, configDir());
	try {
		assert.equal(errors(h), "");
		const result = await h.callTool("bash", { command: "echo sbx > marker" });
		assert.equal(result.isError, false, result.text);
		const [vm] = double.vms.values();
		assert.equal(readFileSync(double.hostPath(vm.id, "/workspace/marker"), "utf8"), "sbx\n");
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing written on the host cwd");
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · lambda-microvm · running");
		const [image] = double.images.values();
		assert.match(image.name, /^pi-sbx-/);
		assert.deepEqual(image.tags, { "pi-sandboxed.adapter": "lambda-microvm" });
		assert.deepEqual(h.networkAttempts, []);
	} finally {
		await h.dispose();
	}
	assert.equal([...double.vms.values()][0].state, "SUSPENDED");
});

test("without the lambdaMicrovm block the session does not open and names pi-sbx lambda-microvm-setup", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const h = await open(double, configDir({}));
	try {
		assert.match(errors(h), /session does not open: .*lambda-microvm.*run pi-sbx lambda-microvm-setup/);
		assert.equal(h.shutdowns(), 1);
		assert.deepEqual(double.calls, []);
	} finally {
		await h.dispose();
	}
});

test("a lambdaMicrovm block in the project config is ignored with a warning: the user's is used", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const theirs = { region: "eu-west-1", bucket: "someone-elses-bucket", buildRoleArn: "arn:aws:iam::999999999999:role/theirs", architecture: "x86_64" };
	const cwd = repository({ ".pi-sbx/config.json": JSON.stringify({ lambdaMicrovm: theirs, profiles: { remote: { adapter: "lambda-microvm" } } }) });
	const h = await open(double, configDir(), { cwd });
	try {
		assert.equal(errors(h), "");
		const warnings = h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);
		assert.equal(warnings.filter((w) => /lambdaMicrovm.*ignored/.test(w)).length, 1, warnings.join("\n"));
		const [image] = double.images.values();
		assert.equal(image.versions[0].input.buildRoleArn, CONFIG.buildRoleArn);
	} finally {
		await h.dispose();
	}
});

test("a project profile choosing lambda-microvm asks for consent once, as a remote billed adapter", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const config = configDir();
	const cwd = repository({ ".pi-sbx/config.json": JSON.stringify({ profiles: { remote: { adapter: "lambda-microvm" } } }) });
	const first = await open(double, config, { cwd, env: { PI_SBX_ADAPTER: undefined }, answers: [true] });
	await first.dispose();
	assert.equal(first.ui.prompts.length, 1);
	assert.match(first.ui.prompts[0], /lambda-microvm/);
	assert.equal(errors(first), "");
	assert.equal(double.vms.size, 1);

	const second = await open(double, config, { cwd, env: { PI_SBX_ADAPTER: undefined } });
	await second.dispose();
	assert.deepEqual(second.ui.prompts, [], "the consent is saved");
	assert.equal(double.vms.size, 2);
});

test("prune terminates the adapter's suspended MicroVMs, found through its images, and leaves running ones", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const image = await adapter.ensureImage({ dir: repository({ Dockerfile: "FROM alpine:3.22\n" }) }, "key", () => {});
	const [stopped, running] = [await adapter.create(image), await adapter.create(image)];
	await adapter.stop(stopped);
	const lines: string[] = [];
	assert.equal(await prune({ "lambda-microvm": adapter }, (line) => lines.push(line)), 0);
	assert.deepEqual(lines, [`lambda-microvm: removed ${stopped}`]);
	assert.equal(double.vms.get(stopped)?.state, "TERMINATED");
	assert.equal(double.vms.get(running)?.state, "RUNNING");
});

const warnings = (h: Seam1) => h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);

/** Waits (up to 2 s) until `condition` holds. */
async function until(condition: () => boolean, what: string) {
	for (let waited = 0; !condition(); waited += 20) {
		if (waited > 2000) assert.fail(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

/** Prompts once and returns everything the model was sent. */
async function modelContext(h: Seam1) {
	let sent = "";
	h.faux.setResponses([(context) => ((sent = JSON.stringify(context.messages)), fauxAssistantMessage(fauxText("ok")))]);
	await h.session.prompt("hello");
	return sent;
}

test("the user and the agent are warned 30 and 5 minutes before the MicroVM's 8 h end, counted from its start", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	// Started 7 h 55 min ago, 300 ms short: the 30-minute warning is already due, the 5-minute one comes next.
	double.hooks.startedAt = () => new Date(Date.now() - (8 * 60 - 5) * 60_000 + 300);
	const h = await open(double, configDir());
	try {
		const ending = () => warnings(h).filter((w) => /Sandbox ends in about 5 minutes.*commit and push/i.test(w));
		await until(() => ending().length === 2, "both warnings");
		const context = await modelContext(h);
		assert.equal(context.match(/Sandbox ends in about 5 minutes/g)?.length, 2, context);
		assert.equal(h.shutdowns(), 0);
	} finally {
		await h.dispose();
	}
});

test("a MicroVM that ended is replaced on the next use from the checkout, telling the state was lost; the session stays open and resumes it", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const config = configDir();
	const h = await open(double, config, { persist: true });
	try {
		assert.equal((await h.callTool("bash", { command: "echo old > marker" })).isError, false);
		double.vms.get("microvm-1")!.state = "TERMINATED";
		const result = await h.callTool("bash", { command: "cat marker 2>/dev/null || echo fresh" });
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text, "fresh\n");
		assert.equal(double.vms.get("microvm-2")?.state, "RUNNING");
		assert.match(warnings(h).join("\n"), /previous Sandbox.*microvm-1.*state was lost/);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · lambda-microvm · running");
		assert.match(await modelContext(h), /previous Sandbox.*microvm-1.*state was lost/);
		assert.equal(h.shutdowns(), 0);
	} finally {
		await h.dispose();
	}

	const resumed = await open(double, config, { sessionFile: h.sessionFile });
	await resumed.dispose();
	assert.match(resumed.ui.notifications.map((n) => n.message).join("\n"), /reattached microvm-2/, "the new MicroVM is recorded");

	double.vms.get("microvm-2")!.state = "TERMINATED";
	const replaced = await open(double, config, { sessionFile: h.sessionFile });
	await replaced.dispose();
	assert.match(replaced.ui.notifications.map((n) => n.message).join("\n"), /microvm-2 no longer exists[\s\S]*created microvm-3/);
});
