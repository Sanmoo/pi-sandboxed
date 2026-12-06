// The Sandbox's Cost estimate on the root session's status line, for adapters that implement `costEstimate`.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { CostEstimateNotPermittedError } from "../../src/adapter.ts";
import { createExtension } from "../../src/index.ts";
import { STATUS_KEY } from "../../src/sandbox.ts";
import { installDouble, installedDoublePath } from "../helpers/installed-double.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";

const FIVE_MINUTES = 5 * 60_000;
const subagentsPath = fileURLToPath(new URL("../../node_modules/@gotgenes/pi-subagents", import.meta.url));

/** An adapter whose `costEstimate` answers with the next of `answers` (the last one repeats); it records every query. */
function charging(answers: (() => Promise<number | undefined>)[]) {
	const adapter = createTempDirAdapter() as TempDirAdapter & { queries: string[] };
	adapter.queries = [];
	adapter.costEstimate = (id) => {
		adapter.queries.push(id);
		return (answers.length > 1 ? answers.shift()! : answers[0]!)();
	};
	return adapter;
}
const usd = (value: number | undefined) => () => Promise.resolve(value);
const notPermitted = () => Promise.reject(new CostEstimateNotPermittedError("read:spending", "the Daytona API key needs the read:spending scope"));
const offline = () => Promise.reject(new Error("fetch failed"));

/** Lets the pending cost query settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function session(adapter: TempDirAdapter, body: (h: Seam1) => Promise<void>) {
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { PI_SBX: "1", PI_SBX_ADAPTER: "double" } });
	try {
		await settle();
		await body(h);
	} finally {
		await h.dispose();
	}
}
const status = (h: Seam1) => h.ui.statuses.get(STATUS_KEY);

test("the status line shows the Cost estimate with two decimals, and <$0.01 below one cent", async () => {
	await session(charging([usd(1.7306108)]), async (h) => assert.equal(status(h), "sbx · double · running · ~$1.73"));
	await session(charging([usd(0.017306108)]), async (h) => assert.equal(status(h), "sbx · double · running · ~$0.02"));
	await session(charging([usd(0.0042)]), async (h) => assert.equal(status(h), "sbx · double · running · <$0.01"));
});

test("without a figure yet, or on an adapter that does not charge, the status line has no cost", async () => {
	await session(charging([usd(undefined)]), async (h) => assert.equal(status(h), "sbx · double · running"));
	await session(createTempDirAdapter(), async (h) => assert.equal(status(h), "sbx · double · running"));
});

test("a key without permission shows `cost: needs read:spending` for the session, notified once", async () => {
	const adapter = charging([notPermitted]);
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		await session(adapter, async (h) => {
			mock.timers.tick(FIVE_MINUTES);
			await settle();
			await h.callTool("bash", { command: "true" });
			assert.equal(status(h), "sbx · double · running · cost: needs read:spending");
			const warnings = h.ui.notifications.filter((n) => /read:spending/.test(n.message));
			assert.equal(warnings.length, 1, h.ui.notifications.map((n) => n.message).join("\n"));
			assert.equal(warnings[0]!.type, "warning");
			assert.match(warnings[0]!.message, /Cost estimate.*Daytona API key needs the read:spending scope/);
		});
	} finally {
		mock.timers.reset();
	}
});

test("a failing refresh keeps the last figure silently, and the Sandbox stays reachable", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		await session(charging([usd(0.5), offline]), async (h) => {
			const notified = h.ui.notifications.length;
			mock.timers.tick(FIVE_MINUTES);
			await settle();
			assert.equal(status(h), "sbx · double · running · ~$0.50");
			assert.equal(h.ui.notifications.length, notified, "no notification");
			const r = await h.callTool("bash", { command: "echo ok" });
			assert.equal(r.isError, false, r.text);
		});
	} finally {
		mock.timers.reset();
	}
});

test("the Cost estimate is queried on open, every 5 minutes, and never after shutdown", async () => {
	const adapter = charging([usd(0.01), usd(0.02), usd(0.03)]);
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		await session(adapter, async (h) => {
			assert.deepEqual(adapter.queries, ["sbx-1"], "queried on open");
			mock.timers.tick(FIVE_MINUTES - 1);
			assert.equal(adapter.queries.length, 1);
			mock.timers.tick(1);
			await settle();
			assert.equal(adapter.queries.length, 2);
			assert.equal(status(h), "sbx · double · running · ~$0.02");
			mock.timers.tick(FIVE_MINUTES);
			await settle();
			assert.equal(status(h), "sbx · double · running · ~$0.03");
		});
		const queries = adapter.queries.length;
		mock.timers.tick(3 * FIVE_MINUTES);
		assert.equal(adapter.queries.length, queries, "no query after shutdown");
	} finally {
		mock.timers.reset();
	}
});

test("a subagent child does not query the Cost estimate", async () => {
	const adapter = charging([usd(0.25)]);
	installDouble(adapter);
	const h = await startSeam1({ extensions: [], installed: [installedDoublePath, subagentsPath], env: { PI_SBX: "1", PI_SBX_ADAPTER: "double" } });
	try {
		await settle();
		const step: FauxResponseStep = (context) => {
			const child = context.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("task:child"));
			const answered = context.messages.some((m) => m.role === "toolResult");
			if (child) return answered ? fauxAssistantMessage(fauxText("child done")) : fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" });
			if (answered) return fauxAssistantMessage(fauxText("parent done"));
			return fauxAssistantMessage(
				fauxToolCall("subagent", { prompt: "task:child", description: "child", subagent_type: "general-purpose", run_in_background: false }),
				{ stopReason: "toolUse" },
			);
		};
		h.faux.setResponses(Array(4).fill(step));
		await h.session.prompt("go");
		assert.equal(h.faux.getPendingResponseCount(), 0, "the child ran");
		assert.deepEqual(adapter.queries, ["sbx-1"], "only the root's query on open");
	} finally {
		await h.dispose();
	}
});
