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
import { prune } from "../../src/prune.ts";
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
		assert.match(h.ui.statuses.get("pi-sbx") ?? "", /^sbx · lambda-microvm · running( · <\$0\.01)?$/);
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
	process.env.PI_SBX_CONFIG_DIR = tempDir("config");
	assert.equal(await prune({ "lambda-microvm": adapter }, { all: true, yes: true }, (line) => lines.push(line)), 0);
	assert.deepEqual(lines.slice(-1), [`lambda-microvm: ${stopped}: removed`]);
	assert.equal(double.vms.get(stopped)?.state, "TERMINATED");
	assert.equal(double.vms.get(running)?.state, "RUNNING");
});

/** A tiny idleStopMinutes (about 120 ms) stands in for mocked timers, as in idle-stop.test.ts. */
const MINUTES = 0.002;
const INTERVAL_MS = MINUTES * 60_000;

async function until(what: string, condition: () => boolean, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
		await sleep(10);
	}
}

test("the MicroVM's idle policy follows idleStopMinutes", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const h = await open(double, configDir({ lambdaMicrovm: CONFIG, idleStopMinutes: 15 }));
	await h.dispose();
	assert.equal(errors(h), "");
	const [, run] = double.calls.find(([method]) => method === "runMicrovm") as [string, { idlePolicy: { maxIdleDurationSeconds: number } }];
	assert.equal(run.idlePolicy.maxIdleDurationSeconds, 900);
});

test("keepAlive pings the runner through a silent exec; idle stop suspends the MicroVM and the next use resumes it intact", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const h = await open(double, configDir({ lambdaMicrovm: CONFIG, idleStopMinutes: MINUTES }));
	try {
		const [vm] = double.vms.values();
		const started = await h.callTool("bash", { command: "echo kept > file; sleep 30 >/dev/null 2>&1 & echo $! > pid" });
		assert.equal(started.isError, false, started.text);

		// The service suspends a MicroVM without ingress traffic, and a silent command makes none (spike #60).
		const from = Date.now();
		const silent = await h.callTool("bash", { command: `sleep ${(INTERVAL_MS * 6) / 1000}` });
		const to = Date.now();
		assert.equal(silent.isError, false, silent.text);
		const times = [from, ...double.requests.filter((r) => r.id === vm.id && r.at >= from && r.at <= to).map((r) => r.at), to];
		const gaps = times.slice(1).map((t, i) => t - times[i]);
		assert.ok(Math.max(...gaps) < INTERVAL_MS, `traffic gaps during the exec: ${gaps.join(", ")} ms`);
		assert.ok(double.requests.some((r) => r.id === vm.id && r.route === "GET /health" && r.at > from && r.at < to));

		await until("the idle stop", () => vm.state === "SUSPENDED" && /^sbx · lambda-microvm · stopped \(idle\)( · |$)/.test(h.ui.statuses.get("pi-sbx") ?? ""));
		const count = double.requests.length;
		await sleep(INTERVAL_MS);
		assert.equal(double.requests.length, count, "no keepAlive once idle-stopped");

		const back = await h.callTool("bash", { command: 'cat file; kill -0 "$(cat pid)" && echo alive; kill "$(cat pid)"' });
		assert.equal(back.text, "kept\nalive\n");
		assert.equal(vm.state, "RUNNING");
	} finally {
		await h.dispose();
	}
});

test("keepAlive turns failed pings into warnings, keeps trying, and stops on release", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const id = await adapter.create(await adapter.ensureImage({ dir: repository({ Dockerfile: "FROM alpine:3.22\n" }) }, "key", () => {}));
	const vm = double.vms.get(id)!;
	const pings = () => double.requests.filter((r) => r.route === "GET /health").length;
	const warnings: string[] = [];
	const release = adapter.keepAlive!(id, (message) => warnings.push(message), MINUTES);
	try {
		await until("a ping", () => pings() > 0);
		vm.state = "SUSPENDED";
		await until("a warning", () => warnings.length > 0);
		assert.match(warnings[0], /keepAlive.*MicroVM/);
		vm.state = "RUNNING";
		const count = pings();
		await until("pings again", () => pings() > count);
	} finally {
		release();
	}
	const count = pings();
	await sleep(INTERVAL_MS);
	assert.equal(pings(), count, "no ping after release");
});

const warnings = (h: Seam1) => h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);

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
		await until("both warnings", () => ending().length === 2);
		const context = await modelContext(h);
		assert.equal(context.match(/Sandbox ends in about 5 minutes/g)?.length, 2, context);
		assert.equal(h.shutdowns(), 0);
	} finally {
		await h.dispose();
	}
});

test("a file tool that finds the MicroVM ended fails telling it was replaced, not with what it made of the failure", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const h = await open(double, configDir());
	try {
		assert.equal((await h.callTool("bash", { command: "echo kept > notes.txt" })).isError, false);
		double.vms.get("microvm-1")!.state = "TERMINATED";
		const edit = await h.callTool("edit", { path: "notes.txt", edits: [{ oldText: "kept", newText: "changed" }] });
		assert.equal(edit.isError, true);
		assert.match(edit.text, /Sandbox ended.*new one was created from the checkout/is);
		assert.equal(double.vms.get("microvm-2")?.state, "RUNNING");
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
		// The operation that found it ended is not run again in the new Sandbox: a command may have run in part.
		const cut = await h.callTool("bash", { command: "echo once >> runs" });
		assert.equal(cut.isError, true);
		assert.match(cut.text, /Sandbox ended.*new one was created from the checkout.*not run.*issue it again/is);
		assert.equal(double.vms.get("microvm-2")?.state, "RUNNING");
		assert.match(h.ui.statuses.get("pi-sbx") ?? "", /^sbx · lambda-microvm · running( · <\$0\.01)?$/);
		const result = await h.callTool("bash", { command: "cat marker runs 2>/dev/null || echo fresh" });
		assert.equal(result.isError, false, result.text);
		assert.equal(result.text, "fresh\n");
		assert.match(warnings(h).join("\n"), /previous Sandbox.*microvm-1.*state was lost/);
		assert.match(h.ui.statuses.get("pi-sbx") ?? "", /^sbx · lambda-microvm · running( · <\$0\.01)?$/);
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
