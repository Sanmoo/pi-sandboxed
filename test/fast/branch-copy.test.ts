// The checkout copy's explicit mode (#134): chosen commits enter a Sandbox, nothing of the host's working tree.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type BranchRequest, copyCheckout } from "../../src/checkout.ts";
import { git } from "../helpers/git-repo.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** On `main`, with a modified and a new file; `t/1` and `base` are one commit each beside it. */
function makeHost() {
	const repo = tempDir("host");
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "main");
	for (const branch of ["t/1", "base"]) {
		git(repo, "checkout", "-q", "-b", branch, "main");
		git(repo, "commit", "-q", "--allow-empty", "-m", branch);
	}
	git(repo, "checkout", "-q", "main");
	writeFileSync(join(repo, "a.txt"), "modified\n");
	writeFileSync(join(repo, "new.txt"), "new\n");
	return repo;
}

const rev = (repo: string, ref: string) => git(repo, "rev-parse", ref);

async function copy(repo: string, request: BranchRequest) {
	const adapter = createTempDirAdapter();
	const id = await adapter.create("image");
	await copyCheckout(adapter, id, { cwd: repo, request, depth: 1, carry: ["new.txt"] }, () => {});
	return adapter.hostPath(id, "workspace");
}

test("the Sandbox is on the requested branch, with its history and nothing of the working tree or carry", async () => {
	const repo = makeHost();
	const ws = await copy(repo, { branch: "t/1", commit: rev(repo, "t/1") });
	assert.equal(git(ws, "branch", "--show-current"), "t/1");
	assert.equal(git(ws, "log", "--format=%s"), "t/1\nmain", "--depth does not apply");
	assert.equal(git(ws, "status", "--porcelain"), "");
	assert.equal(existsSync(join(ws, "new.txt")), false);
	assert.equal(git(ws, "show", "HEAD:a.txt"), "a");
	assert.equal(git(ws, "rev-parse", "refs/pi-sbx/synced/t/1"), rev(repo, "t/1"));
});

test("a branch the host does not have is created in the Sandbox only", async () => {
	const repo = makeHost();
	const ws = await copy(repo, { branch: "t/2", commit: rev(repo, "main") });
	assert.equal(git(ws, "branch", "--show-current"), "t/2");
	assert.equal(rev(ws, "HEAD"), rev(repo, "main"));
	assert.equal(git(repo, "branch", "--list", "t/2"), "");
});

test("other branches arrive as local branches with their sync baselines", async () => {
	const repo = makeHost();
	const ws = await copy(repo, { branch: "t/1", commit: rev(repo, "t/1"), refs: { base: rev(repo, "base") } });
	assert.equal(rev(ws, "base"), rev(repo, "base"));
	assert.equal(git(ws, "rev-parse", "refs/pi-sbx/synced/base"), rev(repo, "base"));
});

test("a start commit of a branch neither in use nor in refs leaves the host's refs as they were", async () => {
	const repo = makeHost();
	const before = git(repo, "for-each-ref");
	const ws = await copy(repo, { branch: "t/2", commit: rev(repo, "base") });
	assert.equal(rev(ws, "HEAD"), rev(repo, "base"));
	assert.equal(git(repo, "for-each-ref"), before);
});

test("a copy that fails leaves the host's refs as they were", async () => {
	const repo = makeHost();
	const before = git(repo, "for-each-ref");
	const blob = rev(repo, "main:a.txt");
	rmSync(join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)));
	await assert.rejects(copy(repo, { branch: "t/2", commit: rev(repo, "base") }), /bundle/);
	assert.equal(git(repo, "for-each-ref"), before);
});

test("a directory that is no git repository fails the explicit copy", async () => {
	await assert.rejects(copy(tempDir("plain"), { branch: "t/1", commit: "HEAD" }), /not a git repository/);
});

