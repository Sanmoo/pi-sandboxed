// Idle stop: the root session stops its Sandbox after idleStopMinutes without session activity, and resumes it on
// the next use. A tiny idleStopMinutes (about 120 ms) stands in for mocked timers.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import { prune } from "../../src/prune.ts";
import { STATUS_KEY } from "../../src/sandbox.ts";
import { git } from "../helpers/git-repo.ts";
import { installDouble, installedDoublePath } from "../helpers/installed-double.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const MINUTES = 0.002;
const INTERVAL_MS = MINUTES * 60_000;
const subagentsPath = fileURLToPath(new URL("../../node_modules/@gotgenes/pi-subagents", import.meta.url));

function sandboxEnv() {
	const config = tempDir("idle-config");
	writeFileSync(join(config, "config.json"), JSON.stringify({ idleStopMinutes: MINUTES }));
	return { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: config };
}

/** An adapter that counts its stops and resumes. */
function counting() {
	const adapter = createTempDirAdapter() as TempDirAdapter & { stops: number; resumes: number };
	adapter.stops = 0;
	adapter.resumes = 0;
	const { stop, resume } = adapter;
	adapter.stop = (id) => (adapter.stops++, stop(id));
	adapter.resume = (id) => (adapter.resumes++, resume(id));
	return adapter;
}

async function session(adapter: TempDirAdapter, body: (h: Seam1) => Promise<void>, extensions: ((pi: ExtensionAPI) => void)[] = []) {
	const h = await startSeam1({ extensions: [createExtension({ double: adapter }), ...extensions], env: sandboxEnv() });
	try {
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
}

const state = async (adapter: TempDirAdapter) => (await adapter.list())[0]?.state;
const status = (h: Seam1) => h.ui.statuses.get(STATUS_KEY);

async function until(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
		await sleep(10);
	}
}

const idleStopped = (h: Seam1, adapter: TempDirAdapter) => until("the idle stop", async () => (await state(adapter)) === "stopped" && status(h) === "sbx · double · stopped (idle)");

/** Prompts once and returns everything the model was sent. */
async function modelContext(h: Seam1, prompt = "hello") {
	let sent = "";
	h.faux.setResponses([(context) => ((sent = JSON.stringify(context.messages)), fauxAssistantMessage(fauxText("ok")))]);
	await h.session.prompt(prompt);
	return sent;
}

test("without session activity the Sandbox is stopped, Pi stays open and the next prompt resumes it", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		assert.deepEqual(adapter.kept, [], "the keepAlive is released");
		assert.equal(h.shutdowns(), 0, "Pi stays open");
		const r = await h.callTool("bash", { command: "echo back" });
		assert.equal(r.isError, false, r.text);
		assert.equal(r.text, "back\n");
		assert.equal(status(h), "sbx · double · running");
		assert.deepEqual(adapter.kept, ["sbx-1"], "kept alive again");
	});
});

test("a prompt starts the resume, which runs while the model writes its first response", async () => {
	const adapter = counting();
	let open!: () => void;
	const gate = new Promise<void>((resolve) => (open = resolve));
	const { resume } = adapter;
	let asked = 0;
	adapter.resume = (id) => (asked++, gate.then(() => resume(id)));
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		let atModel: { asked: number; resumed: number; status?: string } | undefined;
		h.faux.setResponses([
			() => {
				atModel = { asked, resumed: adapter.resumes, status: status(h) };
				open();
				return fauxAssistantMessage(fauxText("ok"));
			},
		]);
		await h.session.prompt("hello");
		assert.deepEqual(atModel, { asked: 1, resumed: 0, status: "sbx · double · resuming" }, "the model was asked while the resume was in flight");
		await until("running again", () => status(h) === "sbx · double · running");
	});
});

test("the agent is told once, in its next run, that processes ended and files were kept", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		assert.match(await modelContext(h), /stopped after 0\.002 minutes without activity.*processes.*ended.*files were kept/);
		assert.equal((await modelContext(h, "again")).match(/without activity/g)?.length, 1, "not repeated in the next run");
	});
});

test("a run that reaches no Sandbox (another extension's tool-free turn) leaves it stopped; the next prompt resumes it", async () => {
	const adapter = counting();
	// A git checkout, so the end of each turn syncs the Sandbox's commits back.
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: sandboxEnv(), prepare: (cwd) => git(cwd, "init", "-q") });
	try {
		await idleStopped(h, adapter);
		h.faux.setResponses([fauxAssistantMessage(fauxText("OK"))]);
		await h.session.sendCustomMessage({ customType: "ping", content: "Reply OK", display: false }, { triggerTurn: true });
		await h.session.agent.waitForIdle();
		assert.equal(adapter.resumes, 0, "not resumed");
		assert.equal(await state(adapter), "stopped");
		await modelContext(h);
		await until("running again", async () => (await state(adapter)) === "running");
		assert.equal(adapter.resumes, 1);
	} finally {
		await h.dispose();
	}
});

test("a long command is never stopped; the clock starts once the run settles", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		const r = await h.callTool("bash", { command: `sleep ${(INTERVAL_MS * 4) / 1000} && echo finished` });
		assert.equal(r.text, "finished\n");
		assert.equal(adapter.stops, 0, "not stopped during the run");
		await idleStopped(h, adapter);
	});
});

test("a user `!` command resumes the Sandbox and runs there", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		const result = await h.userBash("echo mine");
		assert.equal(result.output, "mine\n");
		assert.equal(await state(adapter), "running");
	});
});

test("a run waiting on an open dialog does not keep the Sandbox running; answering it resumes the Sandbox", async () => {
	const adapter = counting();
	let answer!: (value: string) => void;
	await session(adapter, async (h) => {
		h.ui.answers.push(new Promise<string>((resolve) => (answer = resolve)));
		let bash: { text: string; isError: boolean } | undefined;
		let resumedBeforeNextCall = false;
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("request_upload", { path: "notes", reason: "needed" }), { stopReason: "toolUse" }),
			() => {
			resumedBeforeNextCall = adapter.resumes === 1;
			return fauxAssistantMessage(fauxToolCall("bash", { command: "echo after" }), { stopReason: "toolUse" });
		},
			((context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") bash = { text: last.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: last.isError };
				return fauxAssistantMessage(fauxText("done"));
			}) satisfies FauxResponseStep,
		]);
		const run = h.session.prompt("ask me");
		await until("the dialog", () => h.ui.prompts.length > 0);
		await idleStopped(h, adapter);
		answer("Decline");
		await run;
		assert.ok(resumedBeforeNextCall, "the answer, not the next tool call, started the resume");
		assert.deepEqual(bash, { text: "after\n", isError: false });
	});
});

test("a failed resume refuses the tool as for any unreachable Sandbox", async () => {
	const adapter = counting();
	adapter.resume = async () => {
		throw new Error("no capacity");
	};
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		const r = await h.callTool("bash", { command: "echo never" });
		assert.equal(r.isError, true);
		assert.match(r.text, /Sandbox unreachable.*no capacity.*Nothing was run on the host/s);
		assert.match(status(h) ?? "", /unreachable/);
	});
});

test("quitting while idle-stopped does not stop the Sandbox again, and keeps it", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
	});
	assert.equal(adapter.stops, 1);
	assert.deepEqual(await adapter.list(), [{ id: "sbx-1", state: "stopped" }]);
});

test("adapters without keepAlive never stop an idle Sandbox", async () => {
	const adapter = counting();
	(adapter as { keepAlive?: unknown }).keepAlive = undefined;
	await session(adapter, async (h) => {
		await sleep(INTERVAL_MS * 4);
		assert.equal(adapter.stops, 0);
		assert.equal(status(h), "sbx · double · running");
	});
});

test("a background subagent's run keeps the Sandbox running while the root is idle", async () => {
	const adapter = counting();
	installDouble(adapter);
	const h = await startSeam1({ extensions: [], installed: [installedDoublePath, subagentsPath], env: sandboxEnv() });
	try {
		const step: FauxResponseStep = (context) => {
			const prompt = context.messages.find((m) => m.role === "user");
			const isChild = JSON.stringify(prompt?.content ?? "").includes("task:slow");
			const results = context.messages.filter((m) => m.role === "toolResult").length;
			if (isChild) {
				if (results > 0) return fauxAssistantMessage(fauxText("child done"));
				return fauxAssistantMessage(fauxToolCall("bash", { command: `sleep ${(INTERVAL_MS * 5) / 1000} && touch child-done` }), { stopReason: "toolUse" });
			}
			if (results > 0) return fauxAssistantMessage(fauxText("parent done"));
			return fauxAssistantMessage(
				fauxToolCall("subagent", { prompt: "task:slow", description: "slow child", subagent_type: "general-purpose", run_in_background: true }),
				{ stopReason: "toolUse" },
			);
		};
		h.faux.setResponses(Array(10).fill(step));
		await h.session.prompt("go");
		const done = () => existsSync(adapter.hostPath("sbx-1", "/workspace/child-done"));
		await until("the background child's command", done);
		assert.equal(adapter.stops, 0, "not stopped while the child ran");
		await until("the idle stop after the child", () => adapter.stops === 1);
	} finally {
		await h.dispose();
	}
});

test("a Sandbox stopped by an Idle stop while its pi is open survives prune --all --yes and prune <id>", async () => {
	const adapter = counting();
	await session(adapter, async (h) => {
		await idleStopped(h, adapter);
		const lines: string[] = [];
		assert.equal(await prune({ double: adapter }, { all: true, yes: true }, (line) => lines.push(line)), 0);
		assert.deepEqual(lines, ["Nothing to remove."]);
		assert.equal(await prune({ double: adapter }, { ids: ["sbx-1"], yes: true }, (line) => lines.push(line)), 1);
		assert.match(lines.at(-1)!, /sbx-1: in use by session .* \(pi PID \d+\), not removed/);
		assert.equal(await state(adapter), "stopped", "still there");
	});
});
