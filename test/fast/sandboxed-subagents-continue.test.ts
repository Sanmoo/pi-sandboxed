// `continue` (#139): a new agent takes over a kept Sandbox, which is never destroyed before that agent starts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { list } from "../../src/list.ts";
import { readEntries, updateEntry } from "../../src/registry.ts";
import { git } from "../helpers/git-repo.ts";
import { resetRootOnlyDouble, rootOnlyDoublePath } from "../helpers/root-only-double.ts";
import { type Orchestrator, subagentsPath, targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";
import { tempDir } from "../helpers/temp.ts";

type Steps = Parameters<Orchestrator["sandboxed"]>[1];

const COMMIT_X = "git add x && git commit -qm x";
const ONE_AT_A_TIME = { ".pi/subagents.json": '{"maxConcurrent":1}' };

const spawn = (o: Orchestrator, name: string, steps: Steps, args: Record<string, unknown>) => o.call("sandbox_subagent", o.sandboxed(name, steps, args).args);
const again = (o: Orchestrator, name: string, steps: Steps, id: string, args: Record<string, unknown> = {}) => spawn(o, name, steps, { continue: id, ...args });

const shown = (repo: string, id: string) => git(repo, "show", `refs/sbx/${id}/t/1:x`);
const x = (o: Orchestrator) => readFileSync(o.adapter.hostPath("sbx-1", "/workspace/x"), "utf8");

const gone = (o: Orchestrator) =>
	o.until(async () => (await o.adapter.list()).length === 0 && o.anchors().length === 0 && readEntries().length === 0, "the Sandbox to be deleted");
const kept = (o: Orchestrator) =>
	o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0 && readEntries()[0]?.pid === undefined, "the Sandbox to be kept");

/** An agent on `repo` that leaves `x` uncommitted and is stopped; resolves with its id, its Sandbox still ending. */
async function stopped(o: Orchestrator, repo: string, args: Record<string, unknown> = {}) {
	const marks = tempDir("marks");
	const id = o.idOf(await spawn(o, "A", [`echo 1 > x && touch ${marks}/running && sleep 60`], { repo, branch: "t/1", ...args }));
	await o.until(() => existsSync(join(marks, "running")), "the command to run");
	o.service.abort(id);
	await o.wait(id);
	return id;
}

/** The same Orchestrator session's machine after Pi is opened again: same config, cache and adapter. */
const reopened = (o: Orchestrator, body: (o: Orchestrator) => Promise<void>) =>
	withOrchestrator({ adapter: o.adapter, env: { PI_SBX_CONFIG_DIR: o.configDir, XDG_CACHE_HOME: o.cache } }, body);

/** Holds `resume` until `open` is called; `reached` resolves once it is called. */
function holdResume(o: Orchestrator) {
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const resume = o.adapter.resume.bind(o.adapter);
	o.adapter.resume = async (id) => {
		reached.resolve();
		await gate.promise;
		o.adapter.resume = resume;
		return resume(id);
	};
	return { reached: reached.promise, open: () => gate.resolve() };
}

test("a new agent takes over the uncommitted work, its commit arrives under the first agent's id and the Sandbox is deleted", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		let creates = 0;
		o.adapter.create = async () => (creates++, assert.fail("created"));
		const result = await again(o, "B", [`cat x && ${COMMIT_X}`], first);
		const id = o.idOf(result);
		assert.notEqual(id, first);
		assert.ok(result.text.includes(`refs/sbx/${first}/t/1`), result.text);
		await o.wait(id);
		assert.equal(o.results.get("B")![0]!.text.trim(), "1");
		await gone(o);
		assert.equal(shown(repo, first), "1");
		assert.equal(creates, 0);
		const block = /<sandbox>\n([\s\S]*?)\n<\/sandbox>/.exec(o.prompts.get("B")!)![1]!;
		assert.match(block, /taking over/);
		assert.match(block, /branch t\/1/);
		assert.match(block, /git status/);
	});
});

test("continue works from another session, after the first one closed", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await o.close();
		await reopened(o, async (next) => {
			await next.wait(next.idOf(await again(next, "B", [COMMIT_X], first)));
			await gone(next);
			assert.equal(shown(repo, first), "1");
		});
	});
});

test("continue works on a branch made with `from` that no commit has reached the host of", async () => {
	const repo = targetRepo({ "AGENTS.md": "RULES-OF-THE-START\n" });
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo, { branch: "t/new", from: "main" });
		await kept(o);
		await o.wait(o.idOf(await again(o, "B", [COMMIT_X], first)));
		assert.match(o.prompts.get("B")!, /RULES-OF-THE-START/);
		await gone(o);
		assert.equal(git(repo, "show", `refs/sbx/${first}/t/new:x`), "1");
	});
});

test("continue right after the stopped agent's result waits for the last sync still running", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		const first = o.idOf(await spawn(o, "A", [`echo 1 > x && touch ${marks}/running && sleep 60`], { repo, branch: "t/1" }));
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		const gate = Promise.withResolvers<void>();
		const exec = o.adapter.exec.bind(o.adapter);
		let syncing = false;
		o.adapter.exec = async (id, command, options) => {
			if (command.includes("git worktree list") && !syncing) {
				syncing = true;
				await gate.promise;
			}
			return exec(id, command, options);
		};
		o.service.abort(first);
		await o.wait(first);
		await o.until(() => syncing, "the last sync");
		assert.deepEqual(await o.states(), ["running"]);
		setTimeout(() => gate.resolve(), 300);
		const result = await again(o, "B", [COMMIT_X], first);
		assert.equal(result.isError, false, result.text);
		await o.wait(o.idOf(result));
		await gone(o);
		assert.equal(shown(repo, first), "1");
	});
});

test("a third agent continues by the second one's id", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		const second = o.idOf(await again(o, "B", ["echo 2 >> x"], first));
		const [result] = await o.wait(second);
		assert.ok(result!.text.includes(`continue: "${second}"`), result!.text);
		await kept(o);
		assert.deepEqual(readEntries()[0]!.agent!.ids, [first, second]);
		await o.wait(o.idOf(await again(o, "C", [COMMIT_X], second)));
		await gone(o);
		assert.equal(shown(repo, first), "1\n2");
	});
});

test("files that fail to arrive leave the kept Sandbox stopped, and a new continue works", async () => {
	const repo = targetRepo();
	await withOrchestrator({ files: { "notes.md": "N\n" } }, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const send = o.adapter.send.bind(o.adapter);
		o.adapter.send = async () => {
			throw new Error("send broke");
		};
		const [result] = await o.wait(o.idOf(await again(o, "B", [], first, { files: ["notes.md"] })));
		assert.match(result!.text, /files: failed: send broke/);
		await kept(o);
		assert.equal(x(o), "1\n");
		o.adapter.send = send;
		await o.wait(o.idOf(await again(o, "C", [COMMIT_X], first)));
		await gone(o);
	});
});

test("an agent stopped while the kept Sandbox turns on leaves it stopped, and a new continue works", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const held = holdResume(o);
		const second = o.idOf(await again(o, "B", [], first));
		await held.reached;
		o.service.abort(second);
		held.open();
		await o.wait(second);
		await kept(o);
		assert.equal(x(o), "1\n");
		await o.wait(o.idOf(await again(o, "C", [COMMIT_X], first)));
		await gone(o);
	});
});

test("Pi closing while the kept Sandbox turns on leaves it stopped before it exits", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const held = holdResume(o);
		await again(o, "B", [], first);
		await held.reached;
		const closing = o.close();
		setTimeout(held.open, 100);
		await closing;
		assert.deepEqual(await o.states(), ["stopped"]);
		assert.equal(readEntries()[0]!.pid, undefined);
		assert.equal(x(o), "1\n");
		await reopened(o, async (next) => {
			await next.wait(next.idOf(await again(next, "C", [COMMIT_X], first)));
			await gone(next);
		});
	});
});

test("a continue stopped in the queue does not hold the Sandbox", async () => {
	const repo = targetRepo();
	await withOrchestrator({ files: ONE_AT_A_TIME }, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const marks = tempDir("marks");
		const wait = `while [ ! -e ${marks}/go ]; do sleep 0.05; done`;
		const blocker = o.idOf(await spawn(o, "Z", [wait], { repo: targetRepo(), branch: "t/1" }));
		const second = o.idOf(await again(o, "B", [], first));
		const notices = () => o.session.messages.filter((m) => m.role === "custom" && m.customType === "subagent-notification").length;
		const before = notices();
		o.service.abort(second);
		// The stop's notification starts a turn: the next call comes after it.
		await o.until(() => notices() > before, "the stopped agent's notification");
		// By either id: the stopped one's too.
		const third = await again(o, "C", [COMMIT_X], second);
		assert.equal(third.isError, false, third.text);
		writeFileSync(join(marks, "go"), "");
		await o.wait(blocker, o.idOf(third));
		await gone(o);
		assert.equal(shown(repo, first), "1");
	});
});

test("two continues of one Sandbox in one message: one works, the other is refused", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const results = await o.calls(
			o.sandboxed("B", [COMMIT_X], { continue: first }),
			o.sandboxed("C", [COMMIT_X], { continue: first }),
		);
		const refused = results.filter((r) => r.isError);
		assert.equal(refused.length, 1, results.map((r) => r.text).join("\n"));
		assert.match(refused[0]!.text, /in use by agent "agent [BC]"/);
		await o.wait(o.idOf(results.find((r) => !r.isError)!));
		await gone(o);
	});
});

test("files given to continue replace the ones at the same paths", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const file = join(tempDir("inputs"), "spec.md");
		writeFileSync(file, "OLD\n");
		const first = await stopped(o, repo, { files: [file] });
		await kept(o);
		writeFileSync(file, "NEW\n");
		await o.wait(o.idOf(await again(o, "B", [`cat ..${file}`], first, { files: [file] })));
		assert.equal(o.results.get("B")![0]!.text.trim(), "NEW");
		assert.ok(o.prompts.get("B")!.includes(file));
	});
});

test("continue is refused, turning nothing on, for a bad request or a Sandbox that cannot be taken", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		let resumes = 0;
		const resume = o.adapter.resume.bind(o.adapter);
		o.adapter.resume = (id) => (resumes++, resume(id));
		const refused = async (id: string, pattern: RegExp, args: Record<string, unknown> = {}) => {
			const result = await again(o, "B", [], id, args);
			assert.equal(result.isError, true, result.text);
			assert.match(result.text, pattern);
		};
		await refused("nope", /unknown id nope/);
		for (const [field, value] of Object.entries({ repo, branch: "t/1", from: "main", refs: [], profile: "p" })) {
			await refused(first, new RegExp(`"${field}" cannot be given with "continue"`), { [field]: value });
		}
		const set = (change: Parameters<typeof updateEntry>[3]) => updateEntry("double", "sbx-1", repo, change);
		set((e) => (e.pid = process.ppid));
		await refused(first, new RegExp(`in use by agent "agent A" \\(pi PID ${process.ppid}\\)`));
		set((e) => {
			delete e.pid;
			e.agent!.opening = true;
		});
		await refused(first, /opening did not finish/);
		set((e) => delete e.agent!.opening);
		assert.equal(resumes, 0);
		assert.deepEqual(await o.states(), ["stopped"]);
		// A commit to name.
		await o.wait(o.idOf(await again(o, "C", ["git commit -qm c --allow-empty"], first)));
		await kept(o);
		await o.adapter.destroy("sbx-1");
		await refused(first, new RegExp(`no longer exists.*refs/sbx/${first}/t/1`, "s"));
	});
});

test("a launch without `continue` still needs `repo` and `branch`", async () => {
	await withOrchestrator({}, async (o) => {
		for (const [args, field] of [[{ branch: "t/1" }, "repo"], [{ repo: targetRepo() }, "branch"]] as const) {
			const result = await spawn(o, "A", [], args);
			assert.equal(result.isError, true, result.text);
			assert.match(result.text, new RegExp(`"${field}" is required`));
		}
	});
});

test("continue of an agent whose Sandbox was deleted names the refs its commits are in", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = o.idOf(await spawn(o, "A", [`echo 1 > x && ${COMMIT_X}`], { repo, branch: "t/1" }));
		await o.wait(first);
		await gone(o);
		const result = await again(o, "B", [], first);
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, new RegExp(`no longer exists.*refs/sbx/${first}/t/1`, "s"));
	});
});

test("a Sandbox another pi takes while the agent waits in the queue is left untouched, and the agent fails", async () => {
	const repo = targetRepo();
	await withOrchestrator({ files: ONE_AT_A_TIME }, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		const marks = tempDir("marks");
		const blocker = o.idOf(await spawn(o, "Z", [`while [ ! -e ${marks}/go ]; do sleep 0.05; done`], { repo: targetRepo(), branch: "t/1" }));
		const second = o.idOf(await again(o, "B", [], first));
		updateEntry("double", "sbx-1", repo, (e) => (e.pid = process.ppid));
		let touched = 0;
		for (const op of ["resume", "stop", "destroy"] as const) {
			const real = o.adapter[op].bind(o.adapter);
			o.adapter[op] = (id) => ((touched += id === "sbx-1" ? 1 : 0), real(id));
		}
		writeFileSync(join(marks, "go"), "");
		const [, result] = await o.wait(blocker, second);
		assert.match(result!.text, /another pi took/);
		assert.equal(touched, 0);
		assert.equal(readEntries().find((e) => e.sandboxId === "sbx-1")!.pid, process.ppid);
		assert.equal(x(o), "1\n");
	});
});

test("a Sandbox left running by a pi that died is listed as Resumable and is continued", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		await o.adapter.resume("sbx-1");
		const dead = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).trim());
		updateEntry("double", "sbx-1", repo, (e) => (e.pid = dead));
		const lines: string[] = [];
		await list({ double: o.adapter }, { cwd: repo }, (line) => lines.push(line));
		assert.match(lines.join("\n"), /running · Resumable · agent "agent A"/);
		await o.wait(o.idOf(await again(o, "B", [COMMIT_X], first)));
		await gone(o);
		assert.equal(shown(repo, first), "1");
	});
});

test("an agent stopped with the kept Sandbox on, before its first run, leaves it stopped and kept", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const first = await stopped(o, repo);
		await kept(o);
		// Its session loads no pi-sandboxed, which is found out once the Sandbox is on.
		resetRootOnlyDouble();
		await withOrchestrator({ adapter: o.adapter, installed: [rootOnlyDoublePath, subagentsPath], env: { PI_SBX_CONFIG_DIR: o.configDir, XDG_CACHE_HOME: o.cache } }, async (next) => {
			const [result] = await next.wait(next.idOf(await again(next, "B", [], first)));
			assert.match(result!.text, /did not load pi-sandboxed/);
			await kept(next);
			assert.equal(x(next), "1\n");
		});
	});
});
