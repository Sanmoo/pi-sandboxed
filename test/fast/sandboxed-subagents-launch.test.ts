// `sandbox_subagent` (#136): what a launch takes, refuses and leaves behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { list } from "../../src/list.ts";
import { prune } from "../../src/prune.ts";
import { readEntries, updateEntry } from "../../src/registry.ts";
import { githubConfigDir } from "../helpers/github.ts";
import { git } from "../helpers/git-repo.ts";
import { installedDoublePath } from "../helpers/installed-double.ts";
import { type Orchestrator, subagentsPath, targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const commit = (who: string) => `echo ${who} > quem && git add quem && git commit -qm ${who}`;

/** One launch, on `t/1` unless `args` says otherwise; the agent's id. */
async function launch(o: Orchestrator, name: string, steps: Parameters<Orchestrator["sandboxed"]>[1], repo: string, args: Record<string, unknown> = {}) {
	const { args: all } = o.sandboxed(name, steps, { repo, branch: "t/1", ...args });
	return o.idOf(await o.call("sandbox_subagent", all));
}

/** A new commit on `branch` of `repo`, without touching its checkout. */
function advance(repo: string, branch: string): string {
	const next = git(repo, "commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "advanced");
	git(repo, "update-ref", `refs/heads/${branch}`, next);
	return next;
}

const oneAtATime = { ".pi/subagents.json": JSON.stringify({ maxConcurrent: 1 }) };

test("a queued agent works on its own branch, from the commit asked at launch, whatever the host's branch does meanwhile", async () => {
	const repo = targetRepo();
	git(repo, "branch", "t/2");
	const asked = git(repo, "rev-parse", "t/2");
	await withOrchestrator({ files: oneAtATime }, async (o) => {
		const gate = join(tempDir("gate"), "go");
		const a = await launch(o, "A", [`timeout 20 sh -c 'until [ -f ${gate} ]; do sleep 0.05; done'`, commit("A")], repo);
		const b = await launch(o, "B", ["git symbolic-ref --short HEAD; git rev-parse HEAD", commit("B")], repo, { branch: "t/2" });
		assert.equal(o.service.getRecord(b)!.status, "queued");
		advance(repo, "t/2");
		writeFileSync(gate, "");
		await o.wait(a, b);
		assert.equal(o.results.get("B")![0]!.text.trim(), `t/2\n${asked}`);
		assert.equal(git(repo, "rev-parse", `refs/sbx/${b}/t/2^`), asked);
		assert.equal(git(repo, "show", `refs/sbx/${a}/t/1:quem`), "A");
	});
});

test("with a sandbox_subagent queued, a foreground subagent runs on the host; same-description launches keep their own branch", async () => {
	const repo = targetRepo();
	git(repo, "branch", "t/2");
	await withOrchestrator({ files: oneAtATime }, async (o) => {
		const gate = join(o.cwd, "from-local");
		const where = (name: string) => `git symbolic-ref --short HEAD; timeout 20 sh -c 'until [ -f ${gate} ]; do sleep 0.05; done'; ${commit(name)}`;
		const a = await launch(o, "A", [where("A")], repo, { description: "same" });
		const b = await launch(o, "B", [where("B")], repo, { description: "same", branch: "t/2" });
		const local = o.local("C", [{ name: "bash", args: { command: "pwd; echo C > from-local" } }], { run_in_background: false });
		await o.call("subagent", local.args);
		assert.equal(readFileSync(gate, "utf8"), "C\n", "the local agent ran on the host, in the session's directory");
		await o.wait(a, b);
		assert.equal(git(repo, "show", `refs/sbx/${a}/t/1:quem`), "A");
		assert.equal(git(repo, "show", `refs/sbx/${b}/t/2:quem`), "B");
	});
});

test("the agent's result names the refs its last commit already reached", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [commit("A")], repo);
		const [result] = await o.wait(id);
		const head = git(repo, "rev-parse", "--short", `refs/sbx/${id}/t/1`);
		assert.ok(result!.text.includes(`refs/sbx/${id}/t/1 ${head}`), result!.text);
		assert.equal(git(repo, "show", `refs/sbx/${id}/t/1:quem`), "A");
	});
});

test("a sandbox_subagent launched after a local subagent ended, its session closed too, gets its own Sandbox", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		await o.call("subagent", o.local("L", ["echo local > local"], { run_in_background: false }).args);
		const first = await launch(o, "A", [commit("A")], repo);
		await o.wait(first);
		// As `/new` does first: pi-subagents closes the finished agents' sessions, each removing the global service.
		await o.session.extensionRunner.emit({ type: "session_before_switch", reason: "new" });
		const id = await launch(o, "B", [commit("B")], repo);
		const [result] = await o.wait(id);
		assert.match(result!.text, /refs\/sbx/);
		assert.equal(git(repo, "show", `refs/sbx/${id}/t/1:quem`), "B");
	});
});

test("the agent's prompt holds the target's instructions and its branch; the target's extensions never load on the host", async () => {
	const loaded = join(tempDir("marks"), "loaded");
	const repo = targetRepo();
	mkdirSync(join(repo, ".pi/extensions"), { recursive: true });
	writeFileSync(join(repo, ".pi/extensions/x.ts"), `import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(${JSON.stringify(loaded)}, "");\n`);
	writeFileSync(join(repo, "AGENTS.md"), "TARGET INSTRUCTIONS\n");
	symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
	git(repo, "checkout", "-q", "t/1");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "instructions");
	git(repo, "checkout", "-q", "main");
	git(repo, "branch", "extra", "t/1");
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", ["cat .pi/extensions/x.ts"], repo, { refs: ["extra"] });
		await o.wait(id);
		const prompt = o.prompts.get("A")!;
		assert.equal(prompt.split("TARGET INSTRUCTIONS").length - 1, 1, prompt);
		const block = /<sandbox>\n([\s\S]*?)\n<\/sandbox>/.exec(prompt)?.[1];
		assert.ok(block, prompt);
		assert.match(block, /branch t\/1, already checked out/);
		assert.match(block, /extra/);
		assert.match(block, /does not exist in the Sandbox/);
		assert.match(o.results.get("A")![0]!.text, /writeFileSync/);
		assert.equal(existsSync(loaded), false);
	});
});

test("instructions that are a link are read through it within the commit", async () => {
	const repo = targetRepo();
	writeFileSync(join(repo, "REAL.md"), "LINKED INSTRUCTIONS\n");
	symlinkSync("REAL.md", join(repo, "CLAUDE.md"));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "linked");
	git(repo, "branch", "-f", "t/1");
	await withOrchestrator({}, async (o) => {
		await o.wait(await launch(o, "A", [], repo));
		assert.match(o.prompts.get("A")!, /LINKED INSTRUCTIONS/);
	});
});

test("no hook of a repository with a versioned core.hooksPath runs on the host", async () => {
	const repo = targetRepo();
	const ran = join(tempDir("marks"), "ran");
	mkdirSync(join(repo, "hooks"));
	for (const hook of ["post-checkout", "reference-transaction", "post-index-change", "pre-auto-gc"]) {
		writeFileSync(join(repo, "hooks", hook), `#!/bin/sh\necho "${hook} $PWD" >> ${ran}\n`);
		chmodSync(join(repo, "hooks", hook), 0o755);
	}
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "hooks");
	git(repo, "branch", "-f", "t/1");
	git(repo, "config", "core.hooksPath", "hooks");
	// The control: git does run them in this repository.
	git(repo, "update-ref", "refs/heads/control", "HEAD");
	assert.ok(existsSync(ran));
	writeFileSync(ran, "");
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [commit("A")], repo);
		await o.wait(id);
		git(repo, "-c", "core.hooksPath=", "show", `refs/sbx/${id}/t/1:quem`);
		assert.equal(readFileSync(ran, "utf8"), "");
	});
});

test("a new branch starts at `from`; the table's two errors name the branch", async () => {
	const repo = targetRepo();
	const first = git(repo, "rev-parse", "HEAD");
	advance(repo, "main");
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", ["git symbolic-ref --short HEAD; git rev-parse HEAD"], repo, { branch: "new/one", from: "main~1" });
		await o.wait(id);
		assert.equal(o.results.get("A")![0]!.text.trim(), `new/one\n${first}`);
		for (const [args, error] of [
			[{ branch: "t/1", from: "main" }, /branch t\/1 already exists/],
			[{ branch: "gone" }, /branch gone does not exist.*"from"/],
		] as const) {
			const result = await o.call("sandbox_subagent", { prompt: "task:B", description: "b", repo, ...args });
			assert.equal(result.isError, true);
			assert.match(result.text, error);
		}
	});
});

/** Asserts the launch is refused with `error`, and that nothing was created for it. */
async function refused(o: Orchestrator, args: Record<string, unknown>, error: RegExp) {
	const result = await o.call("sandbox_subagent", { prompt: "task:A", description: "a", branch: "t/1", ...args });
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, error);
	assert.deepEqual(await o.adapter.list(), []);
	assert.deepEqual(o.anchors(), []);
	assert.deepEqual(o.service.listAgents(), []);
}

test("a request that cannot work is refused with the cause, creating nothing", async () => {
	const repo = targetRepo();
	const github = targetRepo();
	git(github, "remote", "add", "origin", "https://github.com/acme/widget.git");
	await withOrchestrator({}, async (o) => {
		await refused(o, { repo: tempDir("plain") }, /not a git checkout/);
		await refused(o, { repo, refs: ["nope"] }, /nope is not a local branch/);
		// A revision of a branch is not a branch: git would refuse it only once the Sandbox exists.
		await refused(o, { repo, refs: ["main~0"] }, /main~0 is not a local branch/);
		await refused(o, { repo, refs: ["main@{0}"] }, /main@\{0\} is not a local branch/);
		await refused(o, { repo, profile: "nope" }, /profile "nope" not found/);
		await refused(o, { repo: github }, /no GitHub token for acme\/widget/);
		await refused(o, { repo, subagent_type: "general-purpose", thinking: "huge" }, /thinking/i);
	});
});

test("a GitHub origin with a token is accepted, and the token reaches only the command's environment", async () => {
	const repo = targetRepo();
	git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
	const configDir = githubConfigDir("github_pat_x");
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ adapter: "double", subagentSandboxes: true }));
	await withOrchestrator({ env: { PI_SBX_CONFIG_DIR: configDir } }, async (o) => {
		await o.wait(await launch(o, "A", ["echo $GH_TOKEN"], repo));
		assert.equal(o.results.get("A")![0]!.text.trim(), "github_pat_x");
	});
});

test("without pi-subagents the launch is refused", async () => {
	const repo = targetRepo();
	const adapter = createTempDirAdapter();
	await withOrchestrator({ adapter, installed: [installedDoublePath] }, async (o) => {
		const result = await o.call("sandbox_subagent", { prompt: "task:A", description: "a", repo, branch: "t/1" });
		assert.equal(result.isError, true);
		assert.match(result.text, /needs @gotgenes\/pi-subagents/);
		assert.deepEqual(await adapter.list(), []);
	});
});

test("with another workspace provider already registered the launch is refused", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		o.service.registerWorkspaceProvider({ prepare: async () => undefined });
		await refused(o, { repo }, /WorkspaceProvider is already registered/);
	});
});

/** A repository whose default profile is remote, so it needs consent. */
const remoteRepo = () => {
	const repo = targetRepo();
	mkdirSync(join(repo, ".pi-sbx"));
	writeFileSync(join(repo, ".pi-sbx/config.json"), JSON.stringify({ subagentSandboxes: false, profiles: { remote: { adapter: "daytona" } } }));
	return repo;
};

test("a remote profile asks for consent once for two launches at once, saved under the target repository", async () => {
	const repo = remoteRepo();
	const adapter = createTempDirAdapter("daytona");
	await withOrchestrator({ adapter }, async (o) => {
		o.ui.answers.push(true);
		const launched = await o.calls(o.sandboxed("A", [], { repo, branch: "t/1" }), o.sandboxed("B", [], { repo, branch: "t/1" }));
		await o.wait(...launched.map(o.idOf));
		assert.equal(o.ui.prompts.length, 1, o.ui.prompts.join());
		assert.deepEqual(JSON.parse(readFileSync(join(o.configDir, "consent.json"), "utf8")), { [repo]: { "adapter:daytona": true } });
		await o.wait(await launch(o, "C", [], repo));
		assert.equal(o.ui.prompts.length, 1, "a saved answer does not ask");
		assert.ok(o.ui.notifications.some((n) => n.type === "warning" && /"subagentSandboxes", which is ignored/.test(n.message)));
	});
});

test("refused consent launches nothing", async () => {
	const repo = remoteRepo();
	const adapter = createTempDirAdapter("daytona");
	await withOrchestrator({ adapter }, async (o) => {
		o.ui.answers.push(false);
		await refused(o, { repo }, /you refused/);
	});
});

test("a broken Dockerfile ends the agent with an error naming the step, leaving no Sandbox and no anchor", async () => {
	const repo = targetRepo();
	const adapter = createTempDirAdapter();
	adapter.ensureImage = async () => {
		throw new Error("RUN exploded");
	};
	await withOrchestrator({ adapter }, async (o) => {
		const id = await launch(o, "A", [commit("A")], repo);
		const [result] = await o.wait(id);
		assert.equal(o.service.getRecord(id)!.status, "error");
		assert.match(result!.text, /image: failed: RUN exploded/);
		assert.deepEqual(await adapter.list(), []);
		assert.deepEqual(o.anchors(), []);
		assert.equal(o.results.get("A"), undefined);
	});
});

test("a subagent launched by `subagent` runs on the host and can be resumed", async () => {
	await withOrchestrator({}, async (o) => {
		const id = o.idOf(await o.call("subagent", o.local("L", ["echo one >> local"]).args));
		await o.wait(id);
		o.children.get("L")!.push("echo two >> local");
		const resumed = await o.call("subagent", { resume: id, prompt: "again", description: "again", subagent_type: "general-purpose" });
		assert.equal(resumed.isError, false, resumed.text);
		assert.equal(readFileSync(join(o.cwd, "local"), "utf8"), "one\ntwo\n");
		assert.deepEqual(await o.adapter.list(), []);
	});
});

test("a finished agent leaves its Sandbox stopped and Resumable, listed with its task, and no worktree", async () => {
	const repo = targetRepo();
	const worktrees = git(repo, "worktree", "list");
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [commit("A"), "echo loose > loose"], repo);
		await o.wait(id);
		await o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0, "the end of the agent's life");
		assert.equal(git(repo, "worktree", "list"), worktrees);
		const [entry] = readEntries();
		// Which optional CLIs the double has depends on the machine.
		const { optionalClis, ...agent } = entry!.agent!;
		assert.ok(Array.isArray(optionalClis));
		assert.deepEqual(agent, { ids: [id], description: "agent A", branch: "t/1", commit: git(repo, "rev-parse", "t/1") });
		assert.equal(entry!.repository, repo);
		const lines: string[] = [];
		await list({ double: o.adapter }, { cwd: repo }, (line) => lines.push(line));
		assert.match(lines.join("\n"), /stopped · Resumable · agent "agent A" · branch t\/1/);
		await prune({ double: o.adapter }, { yes: true }, (line) => lines.push(line));
		assert.equal((await o.adapter.list()).length, 1);
	});
});

test("an entry still opening whose pi is gone is Orphaned; one left running by a crash is Resumable", async () => {
	const adapter = createTempDirAdapter();
	const config = tempDir("config");
	const saved = process.env.PI_SBX_CONFIG_DIR;
	process.env.PI_SBX_CONFIG_DIR = config;
	try {
		const dead = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }));
		for (const opening of [true, undefined]) {
			updateEntry("double", await adapter.create("image"), tempDir("repo"), (entry) => {
				entry.pid = dead;
				entry.agent = { ids: ["x"], description: "d", branch: "b", commit: "c", opening };
			});
		}
		const lines: string[] = [];
		await list({ double: adapter }, { all: true, cwd: config }, (line) => lines.push(line));
		assert.match(lines.join("\n"), /sbx-1 · running · Orphaned/);
		assert.match(lines.join("\n"), /sbx-2 · running · Resumable/);
	} finally {
		if (saved === undefined) delete process.env.PI_SBX_CONFIG_DIR;
		else process.env.PI_SBX_CONFIG_DIR = saved;
	}
});

test("closing a finished agent's session reaches no Sandbox", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		await o.wait(await launch(o, "A", ["echo loose > loose"], repo));
		await o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0, "the Sandbox to stop");
		const operations: string[] = [];
		for (const name of ["exec", "send", "receive", "stop", "resume", "destroy"] as const) {
			const original = o.adapter[name].bind(o.adapter) as (...args: unknown[]) => unknown;
			o.adapter[name] = ((...args: unknown[]) => (operations.push(name), original(...args))) as never;
		}
		await o.session.extensionRunner.emit({ type: "session_before_switch", reason: "new" });
		assert.deepEqual(operations, []);
		assert.deepEqual(o.adapter.kept, []);
	});
});

test("the agent's messages reach the orchestrator's UI under its description, and nothing goes to stderr", async () => {
	const repo = targetRepo();
	const written: string[] = [];
	const write = process.stderr.write;
	await withOrchestrator({ config: { postCopy: "echo broken; exit 3" } }, async (o) => {
		process.stderr.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof write;
		try {
			await o.wait(await launch(o, "A", [commit("A")], repo));
		} finally {
			process.stderr.write = write;
		}
		assert.deepEqual(written, []);
		const own = o.ui.notifications.filter((n) => n.message.startsWith("[agent A] "));
		assert.ok(own.some((n) => n.type === "warning" && /post-copy.*failed \(exit 3\)/.test(n.message)));
		assert.deepEqual(
			own.filter((n) => n.type === "info").map((n) => n.message.replace(/ in [\d.]+s$|double:\w+|for .*…$/g, "")),
			["[agent A] pi-sbx · opening a Sandbox ", "[agent A] pi-sbx · image: building ", "[agent A] pi-sbx · ready"],
		);
	});
});

test("an agent waiting for another's image build says so", async () => {
	const repo = targetRepo();
	await withOrchestrator({}, async (o) => {
		const release = Promise.withResolvers<void>();
		const ensureImage = o.adapter.ensureImage.bind(o.adapter);
		o.adapter.ensureImage = async (...args) => {
			await release.promise;
			return ensureImage(...args);
		};
		const ids = (await o.calls(o.sandboxed("A", [], { repo, branch: "t/1" }), o.sandboxed("B", [], { repo, branch: "t/1" }))).map(o.idOf);
		await o.until(() => o.ui.notifications.some((n) => /^\[agent [AB]\] pi-sbx · image: waiting for another open/.test(n.message)), "the waiter's line");
		release.resolve();
		await o.wait(...ids);
	});
});

test("without the option an ordinary session has today's tools, no workspace provider and no file of ours", async () => {
	await withOrchestrator({ config: { subagentSandboxes: false } }, async (o) => {
		const names = o.session.getAllTools().map((tool) => tool.name);
		assert.ok(!names.includes("sandbox_subagent"), names.join());
		assert.deepEqual(names.filter((name) => ["request_upload", "offer_download", "host_bash"].includes(name)), []);
		o.service.registerWorkspaceProvider({ prepare: async () => undefined });
		assert.deepEqual(o.anchors(), []);
	});
});

test("a subagentSandboxes that is not a boolean is a clear error at the start, and the tool does not appear", async () => {
	await withOrchestrator({ config: { subagentSandboxes: "yes" } }, async (o) => {
		assert.ok(!o.session.getAllTools().some((tool) => tool.name === "sandbox_subagent"));
		assert.ok(o.ui.notifications.some((n) => n.type === "error" && /"subagentSandboxes" must be true or false/.test(n.message)));
	});
});

test("neither a subagent nor a sandbox-mode session has sandbox_subagent", async () => {
	await withOrchestrator({}, async (o) => {
		assert.ok(o.session.getAllTools().some((tool) => tool.name === "sandbox_subagent"));
		await o.wait(o.idOf(await o.call("subagent", o.local("L", [{ name: "sandbox_subagent", args: {} }]).args)));
		assert.match(o.results.get("L")![0]!.text, /not found/);
	});
	const configDir = tempDir("config");
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ subagentSandboxes: true }));
	const h = await startSeam1({
		extensions: [createExtension({ double: createTempDirAdapter() })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: configDir },
	});
	try {
		h.faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
		assert.ok(!h.session.getAllTools().some((tool) => tool.name === "sandbox_subagent"));
	} finally {
		await h.dispose();
	}
});
