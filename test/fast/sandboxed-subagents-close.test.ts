// Closing Pi never waits without limit for an adapter, and leaves no Sandbox of a Sandboxed subagent running (#137).
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { readEntries } from "../../src/registry.ts";
import { type Orchestrator, targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";
import { tempDir } from "../helpers/temp.ts";

type Steps = Parameters<Orchestrator["sandboxed"]>[1];

const realSetTimeout = setTimeout;
const pause = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

const launch = async (o: Orchestrator, name: string, steps: Steps, args: Record<string, unknown> = { repo: targetRepo(), branch: "t/1" }) =>
	o.idOf(await o.call("sandbox_subagent", o.sandboxed(name, steps, args).args));

/** Closes under mocked timers; the simulated time it took, to the second and a little over. */
async function closeSimulated(t: TestContext, o: Orchestrator): Promise<number> {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let closed = false;
	const closing = o.close().then(() => (closed = true));
	let seconds = 0;
	for (; !closed && seconds < 600; seconds++) {
		await pause(10);
		t.mock.timers.tick(1000);
	}
	t.mock.timers.reset();
	assert.ok(closed, "closing never ended");
	await closing;
	return seconds;
}

/** Makes `method` of the adapter wait until `release`, then do its work; `reached` resolves once it is called. */
function hold(o: Orchestrator, method: "resume" | "create" | "stop" | "destroy" | "exec" | "send") {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const done = Promise.withResolvers<void>();
	const original = o.adapter[method].bind(o.adapter) as (...args: unknown[]) => Promise<unknown>;
	o.adapter[method] = (async (...args: unknown[]) => {
		reached.resolve();
		await gate.promise;
		try {
			return await original(...args);
		} finally {
			done.resolve();
		}
	}) as never;
	return { reached: reached.promise, release: () => (gate.resolve(), done.promise) };
}

/** An agent that asked a question, its Sandbox idle-stopped since. */
async function idleAsking(o: Orchestrator) {
	const id = await launch(o, "A", [{ name: "ask_parent", args: { question: "which?" } }]);
	await o.wait(id);
	await o.until(async () => (await o.states())[0] === "stopped", "the Idle stop");
	return id;
}

/** An agent on `repo` stopped mid-command and its Sandbox kept. */
async function keptAgent(o: Orchestrator) {
	const marks = tempDir("marks");
	const id = await launch(o, "A", [`touch ${marks}/running && sleep 60`]);
	await o.until(() => existsSync(join(marks, "running")), "the command to run");
	o.service.abort(id);
	await o.wait(id);
	await o.until(() => readEntries()[0]?.pid === undefined, "the Sandbox to be kept");
	return id;
}

async function running(o: Orchestrator) {
	const marks = tempDir("marks");
	await launch(o, "A", [`touch ${marks}/running && sleep 30`]);
	await o.until(() => existsSync(join(marks, "running")), "the command to run");
}

const IDLE = { config: { idleStopMinutes: 0.005 } };

test("closing does not wait for a resume that never answers, and one that answers later ends stopped", async (t) => {
	await withOrchestrator(IDLE, async (o) => {
		await idleAsking(o);
		const resume = hold(o, "resume");
		const seconds = await closeSimulated(t, o);
		assert.ok(seconds <= 60 + 30 + 10, `${seconds}s`);
		assert.deepEqual(await o.states(), ["stopped"]);
		await resume.release();
		await o.until(async () => (await o.states())[0] === "stopped", "the late resume to be undone");
	});
});

test("closing does not wait for a stop that never answers", async (t) => {
	await withOrchestrator({}, async (o) => {
		await running(o);
		hold(o, "stop");
		const seconds = await closeSimulated(t, o);
		assert.ok(seconds <= 30 + 10, `${seconds}s`);
		assert.ok(o.ui.notifications.some((n) => n.type === "warning" && /could not stop Sandbox/.test(n.message)));
	});
});

test("closing does not wait for a destroy that never answers, and the Sandbox is recorded as Orphaned", async (t) => {
	await withOrchestrator({}, async (o) => {
		// Closing during the code copy destroys the Sandbox.
		const copy = hold(o, "send");
		hold(o, "destroy");
		await launch(o, "A", []);
		await copy.reached;
		const seconds = await closeSimulated(t, o);
		assert.ok(seconds <= 30 + 10, `${seconds}s`);
		assert.equal(readEntries()[0]!.agent!.discard, true);
		assert.equal(readEntries()[0]!.pid, undefined);
	});
});

test("closing does not wait for a create that never answers, and the Sandbox it makes later is destroyed", async (t) => {
	await withOrchestrator({}, async (o) => {
		const create = hold(o, "create");
		await launch(o, "A", []);
		await create.reached;
		const seconds = await closeSimulated(t, o);
		assert.ok(seconds <= 60 + 10, `${seconds}s`);
		await create.release();
		await o.until(async () => (await o.adapter.list()).length === 0 && o.anchors().length === 0, "the late Sandbox to be destroyed");
	});
});

test("closing while a continued Sandbox's resume never answers leaves it stopped, also once it answers", async (t) => {
	await withOrchestrator({}, async (o) => {
		const first = await keptAgent(o);
		const resume = hold(o, "resume");
		await launch(o, "B", [], { continue: first });
		await resume.reached;
		const seconds = await closeSimulated(t, o);
		assert.ok(seconds <= 30 + 10, `${seconds}s`);
		assert.deepEqual(await o.states(), ["stopped"]);
		assert.equal(readEntries()[0]!.pid, undefined);
		await resume.release();
		await o.until(async () => (await o.states())[0] === "stopped", "the late resume to be undone");
	});
});

/** A `files` send that, like Daytona's, starts a stopped Sandbox, held until `release`. */
function startingSend(o: Orchestrator) {
	const send = o.adapter.send.bind(o.adapter);
	o.adapter.send = async (id, archive, path) => {
		await o.adapter.resume(id);
		return send(id, archive, path);
	};
	return hold(o, "send");
}

for (const when of ["while closing waits", "after closing gave up on it"] as const) {
	test(`a continued Sandbox's files send that turns it on ${when} leaves it stopped`, async (t) => {
		await withOrchestrator({}, async (o) => {
			const first = await keptAgent(o);
			const file = join(tempDir("files"), "a.md");
			writeFileSync(file, "A\n");
			const send = startingSend(o);
			await launch(o, "B", [], { continue: first, files: [file] });
			await send.reached;
			if (when === "while closing waits") {
				const closing = o.close();
				await pause(300);
				await send.release();
				await closing;
			} else {
				await closeSimulated(t, o);
				await send.release();
			}
			await o.until(async () => (await o.states())[0] === "stopped", "the Sandbox to be stopped");
			await pause(200);
			assert.deepEqual(await o.states(), ["stopped"]);
		});
	});
}

// Pi exits 5 s after losing its terminal, which an extension is told of only by the signal.
for (const when of ["while closing", "before Pi closes"] as const) {
	test(`a terminal that hangs up ${when} has the Sandbox stopped without waiting for the last sync`, async () => {
		await withOrchestrator({}, async (o) => {
			await running(o);
			const exec = o.adapter.exec.bind(o.adapter);
			o.adapter.exec = async (id, command, options) => (command.includes("git worktree list") ? new Promise(() => {}) : exec(id, command, options));
			let closing: Promise<unknown>;
			if (when === "while closing") {
				closing = o.close();
				await pause(300);
				process.emit("SIGHUP");
			} else {
				process.emit("SIGHUP");
				closing = o.close();
			}
			assert.equal(await Promise.race([closing.then(() => "closed"), pause(3000).then(() => "waiting")]), "closed");
			assert.deepEqual(await o.states(), ["stopped"]);
		});
	});
}

test("a terminal that hangs up does not wait for a resume either", async () => {
	await withOrchestrator(IDLE, async (o) => {
		await idleAsking(o);
		const resume = hold(o, "resume");
		const closing = o.close();
		await resume.reached;
		process.emit("SIGHUP");
		assert.equal(await Promise.race([closing.then(() => "closed"), pause(3000).then(() => "waiting")]), "closed");
		assert.deepEqual(await o.states(), ["stopped"]);
		await resume.release();
	});
});

test("closing Pi leaves no SIGHUP listener of ours behind", async () => {
	const before = process.listenerCount("SIGHUP");
	await withOrchestrator({}, async (o) => {
		await o.wait(await launch(o, "A", []));
		await o.close();
		assert.equal(process.listenerCount("SIGHUP"), before);
	});
});
