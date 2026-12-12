// `pi-sbx list`: the Sandboxes of the current repository (its linked worktrees included), or of every one with --all.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { list, mainCheckout } from "../../src/list.ts";
import { updateEntry } from "../../src/registry.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

beforeEach(() => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("list-config");
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

/** A repository with a commit, and a linked worktree under its `.worktrees/`. */
function repository() {
	const main = realpathSync(tempDir("repo"));
	git(main, "init", "-q");
	git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
	const worktree = join(main, ".worktrees", "task");
	git(main, "worktree", "add", "-q", worktree);
	return { main, worktree };
}

async function run(options: { all?: boolean; cwd: string }, adapter: ReturnType<typeof createTempDirAdapter>) {
	const lines: string[] = [];
	const code = await list({ double: adapter }, options, (line) => lines.push(line));
	return { code, out: lines.join("\n") };
}

test("mainCheckout: a worktree, even a removed one, resolves to its main checkout; outside git, the path itself", () => {
	const { main, worktree } = repository();
	assert.equal(mainCheckout(main), main);
	assert.equal(mainCheckout(worktree), main);
	assert.equal(mainCheckout(join(main, ".worktrees", "gone")), main);
	const plain = tempDir("plain");
	assert.equal(mainCheckout(plain), plain);
});

test("list shows the current repository's Sandboxes, worktrees included; --all every one and those of unknown owner", async () => {
	const { main, worktree } = repository();
	const other = realpathSync(tempDir("other"));
	mkdirSync(other, { recursive: true });
	const adapter = createTempDirAdapter();
	for (let i = 0; i < 4; i++) await adapter.create("img");
	await adapter.stop("sbx-2");
	updateEntry("double", "sbx-1", main, (e) => (e.sessions = [{ id: "s1" }]));
	updateEntry("double", "sbx-2", worktree, (e) => (e.uncommitted = true));
	updateEntry("double", "sbx-3", other, () => {});
	adapter.costEstimate = async () => 0.5;

	let r = await run({ cwd: worktree }, adapter);
	assert.equal(r.code, 0);
	assert.match(r.out, new RegExp(`^${main}\n {2}double sbx-1 · running · in use · session s1 · last use .* · ~\\$0\\.50$`, "m"));
	assert.match(r.out, new RegExp(`double sbx-2 · stopped · Orphaned · worktree ${worktree} · .* · uncommitted changes at the last turn`));
	assert.doesNotMatch(r.out, /sbx-3|sbx-4 /);
	assert.match(r.out, /^1 Sandbox of unknown owner not shown: pi-sbx list --all shows them\.$/m);

	r = await run({ all: true, cwd: main }, adapter);
	assert.match(r.out, new RegExp(`^${other}\n {2}double sbx-3 · running`, "m"));
	assert.match(r.out, /^\(repository unknown\)\n {2}double sbx-4 · running · in use/m);
	assert.doesNotMatch(r.out, /not shown/);
});

test("list without Sandboxes says so and exits 0; an adapter that cannot list is skipped", async () => {
	const { main } = repository();
	const adapter = createTempDirAdapter();
	adapter.list = async () => {
		throw new Error("daemon not running");
	};
	const r = await run({ cwd: main }, adapter);
	assert.deepEqual(r, { code: 0, out: `double: skipped (daemon not running)\nNo Sandboxes for ${main}.` });
});
