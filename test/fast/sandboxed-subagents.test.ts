// `sandbox_subagent` (#136): an Orchestrator session launches subagents that work in Sandboxes of their own.
import assert from "node:assert/strict";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { readEntries } from "../../src/registry.ts";
import { forgetSandboxes, forgetSandboxesPath } from "../helpers/forget-sandboxes.ts";
import { git } from "../helpers/git-repo.ts";
import { hostBashOverridePath } from "../helpers/host-bash-override.ts";
import { hostTouchPath } from "../helpers/host-touch.ts";
import { installedDoublePath } from "../helpers/installed-double.ts";
import { type Orchestrator, subagentsPath, targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";
import { resetRootOnlyDouble, rootOnlyDoublePath } from "../helpers/root-only-double.ts";
import { skillsHome, writeSkill } from "../helpers/skills.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** Keeps the adapter's first call of `method` waiting until released. */
function hold(adapter: TempDirAdapter, method: "send" | "ensureImage") {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const original = adapter[method].bind(adapter) as (...args: unknown[]) => Promise<unknown>;
	adapter[method] = (async (...args: unknown[]) => {
		reached.resolve();
		await released.promise;
		return original(...args);
	}) as never;
	return { reached: reached.promise, release: () => released.resolve() };
}

/** One launch on `t/1`, as `call` takes it. */
function spawn(o: Orchestrator, name: string, steps: string[], repo: string) {
	const { args } = o.sandboxed(name, steps, { repo, branch: "t/1" });
	return ["sandbox_subagent", args] as const;
}

const commit = (who: string) => `echo ${who} > quem && git add quem && git commit -qm ${who}`;

test("two launches in one message each work in their own Sandbox, and their commits come back under their ids", async () => {
	const repo = targetRepo();
	const tip = git(repo, "rev-parse", "t/1");
	await withOrchestrator({}, async (o) => {
		const created: string[] = [];
		const create = o.adapter.create.bind(o.adapter);
		o.adapter.create = async (...args) => {
			const id = await create(...args);
			created.push(id);
			return id;
		};
		const launched = await o.calls(o.sandboxed("A", [commit("A")], { repo, branch: "t/1" }), o.sandboxed("B", [commit("B")], { repo, branch: "t/1" }));
		const ids = launched.map(o.idOf);
		assert.match(launched[0]!.text, new RegExp(`refs/sbx/${ids[0]}/`));
		await o.wait(...ids);
		assert.equal(new Set(created).size, 2);
		assert.deepEqual(ids.map((id) => git(repo, "show", `refs/sbx/${id}/t/1:quem`)), ["A", "B"]);
		assert.equal(git(repo, "rev-parse", "t/1"), tip, "the host's branch did not move");
	});
});

// What follows is the safety rule: no tool of a Sandboxed subagent ever runs on the host.

/** A command that leaves a mark wherever it runs: on the host it would land in the agent's anchor or the session's cwd. */
const mark = (dir: string) => `echo host > ${dir}/host-marker`;

test("an agent whose session does not load pi-sandboxed is stopped before it runs anything", async () => {
	const repo = targetRepo();
	resetRootOnlyDouble();
	await withOrchestrator({ installed: [rootOnlyDoublePath, subagentsPath] }, async (o) => {
		const marks = tempDir("marks");
		const id = o.idOf((await o.calls(o.sandboxed("A", [mark(marks)], { repo, branch: "t/1" })))[0]!);
		const [result] = await o.wait(id);
		assert.match(result!.text, /did not load pi-sandboxed/);
		assert.equal(o.service.getRecord(id)!.status, "stopped");
		assert.equal(existsSync(join(marks, "host-marker")), false, "nothing ran on the host");
		await o.until(async () => (await o.adapter.list()).length === 0, "the never-started agent's Sandbox to be destroyed");
		assert.deepEqual(o.anchors(), []);
		assert.ok(o.ui.notifications.some((n) => n.type === "error" && n.message.includes("[agent A]")));
	});
});

test("another extension's bash never runs on the host for a Sandboxed subagent", async () => {
	const repo = targetRepo();
	await withOrchestrator({ installed: [hostBashOverridePath, installedDoublePath, subagentsPath] }, async (o) => {
		const marks = tempDir("marks");
		const id = o.idOf((await o.calls(o.sandboxed("A", [mark(marks)], { repo, branch: "t/1" })))[0]!);
		const [result] = await o.wait(id);
		assert.match(result!.text, /another extension's `bash`/);
		assert.equal(existsSync(join(marks, "host-marker")), false, "nothing ran on the host");
	});
});

test("pi-sandboxed loaded so that subagents would not get it refuses the launch", async () => {
	const repo = targetRepo();
	const adapter = createTempDirAdapter();
	await withOrchestrator({ adapter, installed: [subagentsPath], extensions: [createExtension({ double: adapter })] }, async (o) => {
		const result = await o.call("sandbox_subagent", { prompt: "task:A", description: "a", repo, branch: "t/1" });
		assert.equal(result.isError, true);
		assert.match(result.text, /user settings/);
		assert.equal((await adapter.list()).length, 0);
		assert.deepEqual(o.service.listAgents(), []);
	});
});

for (const when of ["before", "after"] as const) {
	test(`a child whose Sandbox is no longer known ${when} its session starts refuses bash and read, and runs nothing on the host`, async () => {
		const repo = targetRepo();
		const installed = when === "before" ? [forgetSandboxesPath, installedDoublePath, subagentsPath] : undefined;
		await withOrchestrator({ installed }, async (o) => {
			const marks = tempDir("marks");
			if (when === "after") {
				// The agent's first command runs, then its Sandbox is forgotten.
				const exec = o.adapter.exec.bind(o.adapter);
				o.adapter.exec = async (id, command, options) => {
					const result = await exec(id, command, options);
					if (command === "echo first") forgetSandboxes();
					return result;
				};
			}
			const steps = [mark(marks), { name: "read", args: { path: join(marks, "secret") } }];
			writeFileSync(join(marks, "secret"), "host secret");
			const id = o.idOf((await o.calls(o.sandboxed("A", when === "after" ? ["echo first", ...steps] : steps, { repo, branch: "t/1" })))[0]!);
			await o.wait(id);
			const results = o.results.get("A")!.slice(when === "after" ? 1 : 0);
			assert.deepEqual(results.map((r) => r.isError), [true, true], JSON.stringify(results));
			for (const { text } of results) assert.match(text, /Sandbox unreachable.*Nothing was run on the host/s);
			assert.equal(existsSync(join(marks, "host-marker")), false);
		});
	});
}

test("an agent stopped while its Sandbox opens leaves no Sandbox, no anchor and no session", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const copy = hold(o.adapter, "send");
		const marks = tempDir("marks");
		const id = o.idOf((await o.calls(o.sandboxed("A", [mark(marks)], { repo, branch: "t/1" })))[0]!);
		await copy.reached;
		assert.ok(o.service.abort(id));
		copy.release();
		await o.until(async () => (await o.adapter.list()).length === 0 && o.anchors().length === 0, "the opening to be undone");
		await o.wait(id);
		assert.equal(o.service.getRecord(id)!.status, "stopped");
		assert.equal(o.results.get("A"), undefined, "the agent never had a session");
		assert.deepEqual(readEntries(), []);
	});
});

for (const order of ["before", "after"] as const) {
	test(`closing the orchestrator with an agent mid-command stops its Sandbox (pi-sandboxed loaded ${order} pi-subagents)`, async () => {
		const repo = targetRepo();
		const installed = order === "before" ? [installedDoublePath, subagentsPath] : [subagentsPath, installedDoublePath];
		await withOrchestrator({ installed, files: { ".pi/subagents.json": JSON.stringify({ maxConcurrent: 1 }) } }, async (o) => {
			const marks = tempDir("marks");
			const running = `touch ${marks}/running && sleep 30`;
			await o.call(...spawn(o, "A", [running, mark(marks)], repo));
			await o.until(() => existsSync(join(marks, "running")), "the command to run");
			await o.call(...spawn(o, "B", [mark(marks)], repo));
			await o.close();
			assert.deepEqual(await o.states(), ["stopped"]);
			assert.deepEqual(o.anchors(), []);
			assert.equal(readEntries()[0]!.pid, undefined);
			assert.equal(existsSync(join(marks, "host-marker")), false, "no later call, nor the queued agent, ran on the host");
		});
	});
}

test("closing during the code copy leaves no Sandbox, and during the copy it was already registered", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const copy = hold(o.adapter, "send");
		await o.calls(o.sandboxed("A", [], { repo, branch: "t/1" }));
		await copy.reached;
		const [entry] = readEntries();
		assert.equal(entry!.pid, process.pid);
		assert.equal(entry!.agent!.opening, true);
		assert.equal(entry!.agent!.branch, "t/1");
		await o.close();
		assert.deepEqual(await o.states(), []);
		assert.deepEqual(readEntries(), []);
		assert.deepEqual(o.anchors(), []);
		copy.release();
	});
});

test("reloading during an image build creates no agent Sandbox afterwards", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const build = hold(o.adapter, "ensureImage");
		await o.calls(o.sandboxed("A", [], { repo, branch: "t/1" }));
		await build.reached;
		let creates = 0;
		const create = o.adapter.create.bind(o.adapter);
		o.adapter.create = (...args) => (creates++, create(...args));
		await o.session.reload();
		build.release();
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(creates, 0);
		assert.deepEqual(o.anchors(), []);
	});
});

test("an agent that asked a question and is then stopped has its Sandbox stopped", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		const steps = [{ name: "ask_parent", args: { question: "which?" } }, `touch ${marks}/running && sleep 30`];
		const id = o.idOf((await o.calls(o.sandboxed("A", steps, { repo, branch: "t/1" })))[0]!);
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		o.service.abort(id);
		await o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0, "the Sandbox to stop");
		// pi-subagents still holds its workspace, so it accepts a resume: the tools refuse.
		o.children.get("A")!.push(mark(marks));
		await o.call("subagent", { resume: id, prompt: "again", description: "again", subagent_type: "general-purpose" });
		assert.match(o.results.get("A")!.at(-1)!.text, /Sandbox unreachable.*Nothing was run on the host/s);
		assert.equal(existsSync(join(marks, "host-marker")), false);
		assert.deepEqual(await o.states(), ["stopped"]);
	});
});

test("an agent that asked a question keeps its Sandbox, idle-stopped like a root's, and a resume works in it", async () => {
	const repo = targetRepo();
	await withOrchestrator({ config: { idleStopMinutes: 0.005 } }, async (o) => {
		const steps = [{ name: "ask_parent", args: { question: "which?" } }];
		const id = o.idOf((await o.calls(o.sandboxed("A", steps, { repo, branch: "t/1" })))[0]!);
		await o.wait(id);
		const [entry] = readEntries();
		assert.equal(entry!.pid, process.pid, "in use while the question waits");
		await o.until(async () => (await o.states())[0] === "stopped", "the Idle stop");
		o.children.get("A")!.push("echo later > later; cat later");
		await o.call("subagent", { resume: id, prompt: "this one", description: "again", subagent_type: "general-purpose" });
		assert.equal(o.results.get("A")!.at(-1)!.text.trim(), "later");
		await o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0, "the end of the agent's life");
		assert.equal((await o.adapter.list()).length, 1);
		assert.deepEqual(o.adapter.kept, []);
	});
});

test("a Sandbox that ends under an agent is not replaced: its operations fail", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const exec = o.adapter.exec.bind(o.adapter);
		o.adapter.exec = async (id, command, options) => {
			const result = await exec(id, command, options);
			if (command === "echo first") {
				assert.deepEqual(o.adapter.kept, [id], "kept alive while it runs");
				await o.adapter.destroy(id);
			}
			return result;
		};
		const id = o.idOf((await o.calls(o.sandboxed("A", ["echo first", "echo second"], { repo, branch: "t/1" })))[0]!);
		await o.wait(id);
		assert.match(o.results.get("A")![1]!.text, /Sandbox unreachable/);
		assert.deepEqual(await o.adapter.list(), []);
	});
});

test("near its end, an agent is warned that no other Sandbox will replace its own", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		o.adapter.endsAt = async () => new Date(Date.now() + 4 * 60_000);
		await o.wait(o.idOf((await o.calls(o.sandboxed("A", [], { repo, branch: "t/1" })))[0]!));
		const warning = o.ui.notifications.find((n) => n.message.includes("The Sandbox ends in about 4 minutes"));
		assert.match(warning!.message, /its operations fail and no other Sandbox replaces it/);
		assert.doesNotMatch(warning!.message, /creates a new Sandbox/);
	});
});

test("the agent's host tools ask in the orchestrator's UI and run where Pi was opened; other extensions' stay refused", async () => {
	const repo = targetRepo();
	const agent = "---\ndescription: d\ntools: bash, read, host_bash, host_touch, TaskExecute\n---\nWork.\n";
	const installed = [installedDoublePath, subagentsPath, hostTouchPath];
	await withOrchestrator({ installed, files: { ".pi/agents/hoster.md": agent } }, async (o) => {
		const marks = tempDir("marks");
		o.ui.answers.push("Approve");
		const steps = [
			{ name: "host_bash", args: { command: "pwd", reason: "look" } },
			{ name: "host_touch", args: { path: join(marks, "touched") } },
			{ name: "TaskExecute", args: { path: join(marks, "launched") } },
		];
		const id = o.idOf((await o.calls(o.sandboxed("A", steps, { repo, branch: "t/1", subagent_type: "hoster" })))[0]!);
		await o.wait(id);
		const [host, other, launching] = o.results.get("A")!;
		assert.equal(host!.text.trim(), realpathSync(o.cwd));
		assert.equal(o.ui.prompts.length, 1);
		assert.match(other!.text, /not found|not reachable/);
		assert.match(launching!.text, /launches no other agent/);
		assert.equal(existsSync(join(marks, "touched")), false);
		assert.equal(existsSync(join(marks, "launched")), false);
	});
});

test("an agent waiting on approval dialogs is idle-stopped like a root's, until the last one is answered", async () => {
	const repo = targetRepo();
	const agent = "---\ndescription: d\ntools: bash, host_bash\n---\nWork.\n";
	await withOrchestrator({ config: { idleStopMinutes: 0.005 }, files: { ".pi/agents/hoster.md": agent } }, async (o) => {
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		o.ui.answers.push(first.promise, second.promise);
		const ask = { name: "host_bash", args: { command: "true", reason: "look" } };
		const id = o.idOf((await o.calls(o.sandboxed("A", [[ask, ask], "echo back"], { repo, branch: "t/1", subagent_type: "hoster" })))[0]!);
		await o.until(() => o.ui.prompts.length === 1, "the first dialog");
		await o.until(async () => (await o.states())[0] === "stopped", "the Idle stop");
		first.resolve("Decline");
		await o.until(() => o.ui.prompts.length === 2, "the second dialog");
		// Answering was activity: the Sandbox is back, and stops again while the second dialog waits.
		await o.until(async () => (await o.states())[0] === "stopped", "the Idle stop with one dialog left");
		second.resolve("Decline");
		await o.wait(id);
		assert.equal(o.results.get("A")!.at(-1)!.text.trim(), "back");
	});
});

test("the agent reads the user's skills, copied into its Sandbox", async () => {
	const repo = targetRepo();
	const { home, skills } = skillsHome();
	const skill = writeSkill(skills, "plain");
	await withOrchestrator({ adapter: createTempDirAdapter("double-skills"), env: { HOME: home } }, async (o) => {
		const id = o.idOf((await o.calls(o.sandboxed("A", [{ name: "read", args: { path: join(skill, "SKILL.md") } }], { repo, branch: "t/1" })))[0]!);
		await o.wait(id);
		assert.match(o.results.get("A")![0]!.text, /# plain/);
		const [info] = await o.adapter.list();
		assert.ok(existsSync(o.adapter.hostPath(info!.id, join(skill, "SKILL.md"))), "read from the Sandbox's copy");
	});
});
