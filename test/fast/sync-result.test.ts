// The outgoing sync as called by someone other than the turn's end (#134): chosen host repository and ref prefix,
// cancellation, and a result that says what came back and what would be lost with the Sandbox.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { copyCheckout } from "../../src/checkout.ts";
import { readEntry } from "../../src/registry.ts";
import { SandboxConnection } from "../../src/sandbox.ts";
import { syncCommits } from "../../src/sync.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const GIT = "git -c user.name=a -c user.email=a@a";
const commit = (message: string) => `echo ${message} > ${message}.txt && git add . && ${GIT} commit -qm ${message}`;

interface Session {
	repo: string;
	adapter: TempDirAdapter;
	sandbox: SandboxConnection;
	ctx: ExtensionContext;
	warnings: string[];
	ws: string;
	sh(command: string): Promise<void>;
	sync(signal?: AbortSignal): ReturnType<typeof syncCommits>;
}

/** A root session's Sandbox over `makeRepo`'s repository, with the checkout copied. */
async function withSandbox(body: (s: Session) => Promise<void>) {
	const repo = tempDir("host");
	makeRepo(repo);
	process.env.PI_SBX_CONFIG_DIR = githubConfigDir(TOKEN, "app");
	const adapter = createTempDirAdapter();
	const sandbox = new SandboxConnection({ adapter: "double", recreate: false }, { double: adapter });
	const warnings: string[] = [];
	const ctx = {
		cwd: repo,
		hasUI: true,
		ui: { notify: (message: string, type?: string) => type === "warning" && warnings.push(message), setStatus() {} },
		sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined, getHeader: () => undefined, getEntries: () => [] },
		shutdown() {},
	} as unknown as ExtensionContext;
	await sandbox.start(ctx);
	const ws = adapter.hostPath("sbx-1", "workspace");
	try {
		await body({
			repo,
			adapter,
			sandbox,
			ctx,
			warnings,
			ws,
			async sh(command) {
				const { exitCode } = await adapter.exec("sbx-1", command, { cwd: "workspace" });
				assert.equal(exitCode, 0, command);
			},
			sync: (signal) => syncCommits(sandbox, ctx, { repo, prefix: "x", signal }),
		});
	} finally {
		await sandbox.stop(ctx);
	}
}

/** Replaces the Sandbox's /workspace with an explicit copy. */
async function recopy(s: Session, branch: string, commit: string, refs?: Record<string, string>) {
	rmSync(s.ws, { recursive: true });
	mkdirSync(s.ws);
	await copyCheckout(s.adapter, "sbx-1", { cwd: s.repo, request: { branch, commit, refs } }, () => {});
}

test("a commit comes back under the chosen prefix and the result says so; unmoved branches do not", async () => {
	await withSandbox(async (s) => {
		git(s.repo, "branch", "base", "HEAD~1");
		await recopy(s, "t/1", git(s.repo, "rev-parse", "HEAD"), { base: git(s.repo, "rev-parse", "base") });
		assert.deepEqual(await s.sync(), { ok: true, moved: [], uncommitted: false, leftovers: [] });

		await s.sh(commit("four"));
		const four = git(s.ws, "rev-parse", "HEAD");
		assert.deepEqual(await s.sync(), { ok: true, moved: [{ branch: "t/1", commit: four }], uncommitted: false, leftovers: [] });
		assert.equal(git(s.repo, "rev-parse", "refs/sbx/x/t/1"), four);
		assert.equal(git(s.repo, "for-each-ref", "--format=%(refname)", "refs/sbx"), "refs/sbx/x/t/1");
		assert.deepEqual(s.warnings, []);
	});
});

const leftoverCases: [string, string, string[], boolean][] = [
	["a new file", "echo draft > draft.txt", ["uncommitted"], true],
	["a stash over a clean tree", `echo more >> a.txt && ${GIT} stash -q -u`, ["stash"], false],
	["a commit on a detached HEAD", `git checkout -q --detach && ${commit("loose")}`, ["detached"], false],
	[
		"a new file in a worktree inside an ignored directory",
		`echo .worktrees/ >> .gitignore && ${GIT} commit -qam ignore && git worktree add -q .worktrees/x -b x && echo draft > .worktrees/x/draft.txt`,
		["uncommitted"],
		false,
	],
	[
		"a detached commit in a worktree",
		`git worktree add -q --detach ../wt && cd ../wt && ${commit("loose")}`,
		["detached"],
		false,
	],
	["a worktree whose directory is gone", "git worktree add -q ../gone -b gone && rm -rf ../gone", [], false],
];

for (const [what, command, leftovers, uncommitted] of leftoverCases) {
	test(`the result and the registry after ${what}`, async () => {
		await withSandbox(async (s) => {
			await s.sh(`git add -A && ${GIT} commit -qm copied`);
			await s.sh(command);
			const result = await s.sync();
			assert.equal(result.ok, true, s.warnings.join("\n"));
			assert.deepEqual(result.leftovers, leftovers);
			assert.equal(result.uncommitted, uncommitted);
			assert.equal(readEntry("double", "sbx-1")?.uncommitted, uncommitted, "the registry: only /workspace's changes");
		});
	});
}

test("nothing is left over once the work is committed on a branch", async () => {
	await withSandbox(async (s) => {
		await s.sh(`git add -A && ${GIT} commit -qm copied && ${commit("four")}`);
		assert.deepEqual((await s.sync()).leftovers, []);
	});
});

test("an unreachable Sandbox is a failed result, not an error", async () => {
	await withSandbox(async (s) => {
		await s.adapter.destroy("sbx-1");
		s.adapter.list = async () => {
			throw new Error("no network");
		};
		assert.deepEqual(await s.sync(), { ok: false, moved: [] });
		assert.match(s.warnings.join("\n"), /sync: failed/);
	});
});

test("aborting during a command that does not answer fails the result and aborts the command", { timeout: 20_000 }, async () => {
	await withSandbox(async (s) => {
		const abort = new AbortController();
		const exec = s.adapter.exec;
		let aborted = false;
		s.adapter.exec = (id, _command, options) => {
			options.signal?.addEventListener("abort", () => (aborted = true));
			setTimeout(() => abort.abort(), 50);
			return new Promise(() => {}); // never answers
		};
		const result = await s.sync(abort.signal);
		s.adapter.exec = exec;
		assert.deepEqual(result, { ok: false, moved: [] });
		assert.equal(aborted, true);
	});
});

test("neither the explicit copy nor the sync runs the repository's hooks on the host", async () => {
	await withSandbox(async (s) => {
		const ran = join(tempDir("hooks"), "ran");
		mkdirSync(join(s.repo, ".githooks"));
		for (const hook of ["post-checkout", "reference-transaction"]) {
			const path = join(s.repo, ".githooks", hook);
			writeFileSync(path, `#!/bin/sh\necho ${hook} >> '${ran}'\n`);
			chmodSync(path, 0o755);
		}
		git(s.repo, "add", ".githooks");
		git(s.repo, "commit", "-qm", "hooks");
		const head = git(s.repo, "rev-parse", "HEAD");
		git(s.repo, "config", "core.hooksPath", ".githooks");

		await recopy(s, "t/1", head);
		await s.sh(commit("four"));
		assert.equal((await s.sync()).moved.length, 1, s.warnings.join("\n"));
		assert.equal(existsSync(ran), false);
	});
});
