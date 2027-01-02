// The end of a Sandboxed subagent's life (#137): its Sandbox is deleted only when nothing would be lost.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { list } from "../../src/list.ts";
import { readEntries } from "../../src/registry.ts";
import { git } from "../helpers/git-repo.ts";
import { installedDoublePath } from "../helpers/installed-double.ts";
import { type Orchestrator, subagentsPath, targetRepo, withOrchestrator, gone, kept, commit } from "../helpers/orchestrator.ts";
import { tempDir } from "../helpers/temp.ts";

/** One launch on `t/1`; the agent's id. */
async function launch(o: Orchestrator, name: string, steps: Parameters<Orchestrator["sandboxed"]>[1], repo: string, args: Record<string, unknown> = {}) {
	return o.idOf(await o.call(...spawn(o, name, steps, repo, args)));
}

function spawn(o: Orchestrator, name: string, steps: Parameters<Orchestrator["sandboxed"]>[1], repo: string, args: Record<string, unknown> = {}) {
	return ["sandbox_subagent", o.sandboxed(name, steps, { repo, branch: "t/1", ...args }).args] as const;
}

const ref = (repo: string, id: string, path = "quem") => git(repo, "show", `refs/sbx/${id}/t/1:${path}`);

test("an agent that committed everything leaves no Sandbox, anchor or registry entry", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [commit("A")], repo);
		const [result] = await o.wait(id);
		assert.ok(result!.text.includes(`refs/sbx/${id}/t/1 ${git(repo, "rev-parse", "--short", `refs/sbx/${id}/t/1`)}`), result!.text);
		assert.doesNotMatch(result!.text, /continue:/);
		await gone(o);
		assert.equal(ref(repo, id), "A");
	});
});

test("an agent whose push the host could not fetch leaves no Sandbox: its commits came without it", async () => {
	const repo = targetRepo();
	const origin = join(tempDir("remote"), "app.git");
	git(repo, "clone", "-q", "--bare", repo, origin);
	git(repo, "remote", "add", "origin", origin);
	await withOrchestrator({}, async (o) => {
		const unreachable = `git -C '${repo}' remote set-url origin '${origin}/missing'`;
		const id = await launch(o, "A", [`${commit("A")} && git push -q origin t/1 && ${unreachable}`], repo);
		const [result] = await o.wait(id);
		assert.doesNotMatch(result!.text, /last sync failed|continue:/);
		await gone(o);
		assert.equal(ref(repo, id), "A");
		assert.match(o.ui.notifications.map((n) => n.message).join("\n"), /could not fetch origin/);
	});
});

const LEFT: [string, string, RegExp][] = [
	["a file not committed", "echo x > loose", /uncommitted changes/],
	["a stash over a clean tree", "echo x >> README && git stash -q", /a stash/],
	["a commit on a detached HEAD", "git checkout -q --detach && git commit -qm d --allow-empty", /commits outside a branch/],
	[
		"a new file in a worktree in an ignored directory",
		"echo .wt/ >> .git/info/exclude && git worktree add -q .wt/a -b other && echo x > .wt/a/new",
		/uncommitted changes/,
	],
	["a removed worktree whose detached HEAD had a commit", "git worktree add -q --detach ../gone && git -C ../gone commit -qm d --allow-empty && rm -rf ../gone", /commits outside a branch/],
	["a new file that `status.showUntrackedFiles` hides", "git config status.showUntrackedFiles no && echo x > loose", /uncommitted changes/],
];

for (const [what, command, reason] of LEFT) {
	test(`an agent that leaves ${what} has its Sandbox kept, and the result says why`, async () => {
		const repo = targetRepo();
		await withOrchestrator({}, async (o) => {
			const id = await launch(o, "A", [command], repo);
			const [result] = await o.wait(id);
			assert.match(result!.text, reason);
			assert.ok(result!.text.includes(`continue: "${id}"`), result!.text);
			await kept(o);
		});
	});
}

// A submodule's own commits and stashes exist only in the Sandbox: the superproject's branches carry pointers, not them.
const AS = "git -c user.name=a -c user.email=a@a";
const add = (from: string, path: string) => `git -c protocol.file.allow=always submodule --quiet add ${from} ${path} && ${AS} commit -qm add-${path}`;
const inside = (path: string) => `${AS} -C ${path} commit -qm local --allow-empty`;
const pointer = (path: string) => `git add ${path} && ${AS} commit -qm pointer`;

const SUBMODULE: [string, (lib: string) => string][] = [
	["a commit inside a submodule, its pointer committed", (lib) => `${add(lib, "lib")} && ${inside("lib")} && ${pointer("lib")}`],
	["a stash inside a submodule", (lib) => `${add(lib, "lib")} && echo x >> lib/README && ${AS} -C lib stash -q`],
	["a file a submodule's own config hides", (lib) => `${add(lib, "lib")} && git -C lib config status.showUntrackedFiles no && echo x > lib/loose`],
	[
		"a commit inside a nested submodule, every pointer committed",
		(lib) =>
			`${add(lib, "lib")} && cd lib && ${add(lib, "nested")} && ${inside("nested")} && ${pointer("nested")} && ${AS} push -q origin HEAD:side && cd .. && ${pointer("lib")}`,
	],
	[
		"a commit inside a submodule that was then deinitialized",
		(lib) => `${add(lib, "lib")} && ${inside("lib")} && ${pointer("lib")} && git submodule --quiet deinit -f lib`,
	],
	[
		"a submodule the host cannot check",
		(lib) => `${add(lib, "lib")} && git submodule --quiet deinit -f lib && echo broken > .git/modules/lib/HEAD`,
	],
	["a repository committed as a gitlink, with no remote", () => `git init -q emb && ${inside("emb")} && ${pointer("emb")}`],
	[
		"a file in a submodule that was never initialized",
		(lib) => `${add(lib, "lib")} && git submodule --quiet deinit -f lib && echo x > lib/loose`,
	],
];

for (const [what, command] of SUBMODULE) {
	test(`an agent that leaves ${what} has its Sandbox kept for it`, async () => {
		const repo = targetRepo();
		const lib = targetRepo();
		await withOrchestrator({}, async (o) => {
			const id = await launch(o, "A", [command(lib)], repo);
			const [result] = await o.wait(id);
			assert.match(result!.text, /unsaved work in a submodule/, o.results.get("A")![0]!.text);
			await kept(o);
		});
	});
}

test("an agent that only added a submodule, with nothing of its own in it, leaves no Sandbox", async () => {
	const repo = targetRepo();
	const lib = targetRepo();
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [add(lib, "lib")], repo);
		const [result] = await o.wait(id);
		assert.doesNotMatch(result!.text, /continue:/, o.results.get("A")![0]!.text);
		await gone(o);
	});
});

test("a finished agent whose last turn's sync failed has its Sandbox kept for that", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const exec = o.adapter.exec.bind(o.adapter);
		let failing = true;
		o.adapter.exec = async (id, command, options) => {
			if (failing && command.includes("git worktree list")) throw new Error("boom");
			return exec(id, command, options);
		};
		const id = await launch(o, "A", [], repo);
		const [result] = await o.wait(id);
		failing = false;
		assert.match(result!.text, /the last sync failed/);
		await kept(o);
	});
});

test("with `repo` removed while the agent runs, the result says the Sandbox is kept, why and how to continue, and `continue` is refused", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		const wait = `touch ${marks}/running && while [ ! -e ${marks}/go ]; do sleep 0.05; done`;
		const id = await launch(o, "A", [`${commit("A")} && ${wait}`], repo);
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		rmSync(repo, { recursive: true, force: true });
		writeFileSync(join(marks, "go"), "");
		const [result] = await o.wait(id);
		assert.ok(result!.text.includes(`the repository ${repo} is gone`), result!.text);
		assert.match(result!.text, /stopped and kept/);
		assert.ok(result!.text.includes(`continue: "${id}"`), result!.text);
		await kept(o);
		const again = await o.call("sandbox_subagent", { continue: id, prompt: "task:B", description: "b" });
		assert.equal(again.isError, true, again.text);
		assert.ok(again.text.includes(repo), again.text);
		assert.match(again.text, /not a git checkout any more/);
		assert.equal(o.service.listAgents().length, 1, "nothing was launched");
		assert.deepEqual(await o.states(), ["stopped"]);
	});
});

/** Fails the syncs `of` picks: the turns', so that only the last sync can bring the work. */
function failSyncs(o: Orchestrator, of: () => boolean) {
	const exec = o.adapter.exec.bind(o.adapter);
	o.adapter.exec = async (id, command, options) => {
		if (command.includes("git worktree list") && of()) throw new Error("boom");
		return exec(id, command, options);
	};
}

test("an agent stopped mid-command has its commit on the host and its Sandbox kept", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		let syncs = 0;
		// A stopped agent has two turns end: the one mid-command and the aborted one after it.
		failSyncs(o, () => ++syncs <= 2);
		const id = await launch(o, "A", [`${commit("A")} && touch ${marks}/running && sleep 60`], repo);
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		o.service.abort(id);
		await kept(o);
		assert.equal(ref(repo, id), "A");
		const [result] = await o.wait(id);
		assert.match(result!.text, /the agent was stopped/);
		assert.match(result!.text, /may still advance/);
		assert.ok(result!.text.includes(`continue: "${id}"`), result!.text);
	});
});

const LIMITED = { ".pi/agents/limited.md": "---\ndescription: three turns\nmax_turns: 3\n---\nWork.\n" };

for (const [what, steps, args, reason] of [
	["reaches its type's turn limit", [commit("A"), "true", "true", "true"], { subagent_type: "limited" }, /reached its turn limit/],
	["ends with a model error", [commit("A"), { error: "boom" }], {}, /failed with an error/],
] as const) {
	test(`an agent that ${what}, all committed, has its Sandbox kept`, async () => {
		const repo = targetRepo();
		await withOrchestrator({ files: LIMITED }, async (o) => {
			failSyncs(o, () => o.service.listAgents()[0]?.status === "running");
			const id = await launch(o, "A", [...steps], repo, args);
			const [result] = await o.wait(id);
			assert.match(result!.text, reason);
			assert.ok(result!.text.includes(`continue: "${id}"`), result!.text);
			await kept(o);
			assert.equal(ref(repo, id), "A");
		});
	});
}

const ask = { name: "ask_parent", args: { question: "which?" } };

test("an agent that asked a question keeps its Sandbox open; resumed, it commits, ends and the Sandbox is deleted", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [ask], repo);
		await o.wait(id);
		assert.deepEqual(await o.states(), ["running"]);
		o.children.get("A")!.push(commit("A"));
		await o.call("subagent", { resume: id, prompt: "this one", description: "again", subagent_type: "general-purpose" });
		await gone(o);
		assert.equal(ref(repo, id), "A");
	});
});

for (const order of ["before", "after"] as const) {
	const installed = order === "before" ? [installedDoublePath, subagentsPath] : [subagentsPath, installedDoublePath];

	test(`switching session with a question unanswered and all committed deletes the Sandbox (pi-sandboxed ${order} pi-subagents)`, async () => {
		const repo = targetRepo();
		await withOrchestrator({ installed }, async (o) => {
			const id = await launch(o, "A", [commit("A"), ask], repo);
			await o.wait(id);
			await o.session.extensionRunner.emit({ type: "session_before_switch", reason: "new" });
			await o.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
			assert.deepEqual(await o.adapter.list(), []);
			assert.deepEqual(o.anchors(), []);
			assert.deepEqual(readEntries(), []);
		});
	});

	test(`closing with a question unanswered and all committed deletes the Sandbox (pi-sandboxed ${order} pi-subagents)`, async () => {
		const repo = targetRepo();
		await withOrchestrator({ installed }, async (o) => {
			await o.wait(await launch(o, "A", [commit("A"), ask], repo));
			await o.close();
			assert.deepEqual(await o.adapter.list(), []);
			assert.deepEqual(readEntries(), []);
		});
	});

	test(`closing with an agent's commit not yet brought leaves it in the ref and the Sandbox kept (pi-sandboxed ${order} pi-subagents)`, async () => {
		const repo = targetRepo();
		await withOrchestrator({ installed }, async (o) => {
			const marks = tempDir("marks");
			const id = await launch(o, "A", [`${commit("A")} && touch ${marks}/running && sleep 30`], repo);
			await o.until(() => existsSync(join(marks, "running")), "the command to run");
			await o.close();
			await o.session.agent.waitForIdle();
			// A turn the stop's notification starts while closing is aborted.
			const notified = o.session.messages.findIndex((m) => m.role === "custom" && m.customType === "subagent-notification");
			const after = notified < 0 ? [] : o.session.messages.slice(notified + 1);
			assert.deepEqual(after.filter((m) => m.role === "assistant" && m.stopReason !== "aborted"), []);
			assert.equal(ref(repo, id), "A");
			assert.deepEqual(await o.states(), ["stopped"]);
			assert.deepEqual(o.anchors(), []);
			assert.equal(readEntries()[0]!.pid, undefined);
		});
	});
}

test("closing right after an agent finished waits for its Sandbox to be deleted", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const release = Promise.withResolvers<void>();
		const destroy = o.adapter.destroy.bind(o.adapter);
		o.adapter.destroy = async (id) => {
			await release.promise;
			return destroy(id);
		};
		await o.wait(await launch(o, "A", [commit("A")], repo));
		let closed = false;
		const closing = o.close().then(() => (closed = true));
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(closed, false);
		release.resolve();
		await closing;
		assert.deepEqual(await o.adapter.list(), []);
	});
});

test("a Sandbox that cannot be destroyed is warned about and listed as Orphaned", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		o.adapter.destroy = async () => {
			throw new Error("no");
		};
		await o.wait(await launch(o, "A", [commit("A")], repo));
		await o.until(() => o.ui.notifications.some((n) => n.type === "warning" && n.message.includes("could not destroy")), "the warning");
		await o.until(() => readEntries()[0]?.pid === undefined, "the entry to be released");
		const lines: string[] = [];
		await list({ double: o.adapter }, { cwd: repo }, (line) => lines.push(line));
		assert.match(lines.join("\n"), /Orphaned/);
	});
});

test("a launch removes the anchors of dead `pi`s and leaves those of live ones", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const dead = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).trim());
		const dir = join(o.cache, "pi-sbx", "anchors");
		for (const name of [`${dead}-old`, `${process.ppid}-live`]) mkdirSync(join(dir, name), { recursive: true });
		await o.wait(await launch(o, "A", [], repo));
		await o.until(() => o.anchors().length === 1, "the agent's own anchor to go");
		assert.deepEqual(o.anchors(), [`${process.ppid}-live`]);
	});
});

test("with a sync that never answers, closing takes no longer than the 60 s deadline", async (t) => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		await launch(o, "A", [`touch ${marks}/running && sleep 30`], repo);
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		const reached = Promise.withResolvers<void>();
		const exec = o.adapter.exec.bind(o.adapter);
		o.adapter.exec = async (id, command, options) => {
			if (!command.includes("git worktree list")) return exec(id, command, options);
			reached.resolve();
			return new Promise(() => {});
		};
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let closed = false;
		const closing = o.close().then(() => (closed = true));
		await reached.promise;
		t.mock.timers.tick(59_999);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(closed, false);
		t.mock.timers.tick(1);
		await closing;
		t.mock.timers.reset();
		assert.deepEqual(await o.states(), ["stopped"]);
	});
});
