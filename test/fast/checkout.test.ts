// Seam 1: the user's checkout enters a new Sandbox by copy (#9), from a temporary git repository.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutCredentials } from "../../src/checkout.ts";
import { createExtension } from "../../src/index.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";

async function withRepoSession(
	config: Record<string, unknown>,
	env: Record<string, string>,
	body: (h: Seam1, adapter: TempDirAdapter, workspace: string) => Promise<void>,
) {
	const configDir = githubConfigDir(TOKEN, "app");
	writeFileSync(join(configDir, "config.json"), JSON.stringify(config));
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: configDir, ...env },
		prepare: makeRepo,
	});
	try {
		await body(h, adapter, adapter.hostPath("sbx-1", "workspace"));
	} finally {
		await h.dispose();
	}
}

const logOf = (h: Seam1) => h.ui.notifications.map((n) => n.message);

test("a new Sandbox gets the checkout: history, uncommitted and untracked files, not ignored ones; plus carry and post-copy", async () => {
	const config = { carry: [".codegraph", "missing-dir"], postCopy: "ls .codegraph > post-copy-ran" };
	await withRepoSession(config, {}, async (h, _adapter, ws) => {
		const statusBefore = git(h.cwd, "status", "--porcelain");

		assert.equal(git(ws, "log", "--format=%s"), "three\ntwo\none");
		assert.equal(git(ws, "branch", "--show-current"), "feat");
		assert.equal(git(ws, "rev-parse", "HEAD"), git(h.cwd, "rev-parse", "HEAD"));
		assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "a.txt modified\n");
		assert.equal(readFileSync(join(ws, "b.txt"), "utf8"), "b.txt staged\n");
		assert.equal(readFileSync(join(ws, "c.txt"), "utf8"), "c.txt v1\n");
		assert.equal(existsSync(join(ws, "gone.txt")), false, "a deleted file stays deleted");
		assert.equal(readFileSync(join(ws, "new dir/untracked.txt"), "utf8"), "untracked\n");
		assert.equal(existsSync(join(ws, ".env")), false, "ignored files stay out");
		assert.equal(existsSync(join(ws, "node_modules")), false, "ignored dependencies stay out");
		assert.equal(readFileSync(join(ws, ".codegraph/codegraph.db"), "utf8"), "index\n", "carry paths are copied");
		assert.equal(readFileSync(join(ws, "post-copy-ran"), "utf8"), "codegraph.db\n", "post-copy runs in /workspace after the copy");
		assert.equal(git(ws, "remote", "get-url", "origin"), "https://github.com/acme/app.git");
		assert.equal(existsSync(join(ws, "..", "tmp", "pi-sbx-checkout")), false, "the staging dir is removed");

		// Sync baseline (#10): what the host already has, per branch.
		const head = git(h.cwd, "rev-parse", "HEAD");
		assert.equal(git(ws, "rev-parse", "refs/pi-sbx/synced/feat"), head);

		assert.equal(git(h.cwd, "status", "--porcelain"), statusBefore, "the host checkout is untouched");

		const log = logOf(h);
		assert.ok(log.some((l) => /checkout: \d+(\.\d+)? (B|KB|MB)/.test(l)), log.join("\n"));
		assert.ok(log.some((l) => /extra paths: .codegraph\b/.test(l) && /missing-dir.*missing/.test(l)), log.join("\n"));
		assert.ok(log.some((l) => /post-copy: .*ok/.test(l)), log.join("\n"));
		assert.match(log.at(-1)!, /ready in/);
	});
});

test("--depth limits the copied history", async () => {
	await withRepoSession({}, { PI_SBX_DEPTH: "2" }, async (h, _adapter, ws) => {
		assert.equal(git(ws, "log", "--format=%s"), "three\ntwo");
		assert.equal(git(ws, "rev-parse", "--is-shallow-repository"), "true");
		assert.equal(git(ws, "branch", "--show-current"), "feat");
		assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "a.txt modified\n");
		assert.equal(git(ws, "rev-parse", "refs/pi-sbx/synced/feat"), git(h.cwd, "rev-parse", "HEAD"));
	});
});

test("a failing post-copy command is a warning and the session still opens", async () => {
	await withRepoSession({ postCopy: "echo boom; exit 3" }, {}, async (h) => {
		const warning = h.ui.notifications.find((n) => n.type === "warning");
		assert.match(warning?.message ?? "", /post-copy: .*exit 3.*boom/s);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · running");
		const result = await h.callTool("bash", { command: "cat c.txt" });
		assert.equal(result.text.trim(), "c.txt v1");
	});
});

test("credentials in the host's origin URL never enter the Sandbox", async () => {
	const configDir = githubConfigDir(TOKEN, "app");
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: configDir },
		prepare: (cwd) => {
			makeRepo(cwd);
			git(cwd, "remote", "set-url", "origin", "https://alice:s3cr3t-token@github.com/acme/app.git");
		},
	});
	try {
		const ws = adapter.hostPath("sbx-1", "workspace");
		assert.equal(git(ws, "remote", "get-url", "origin"), "https://github.com/acme/app.git");
		assert.doesNotMatch(readFileSync(join(ws, ".git/config"), "utf8"), /s3cr3t-token|alice/);
	} finally {
		await h.dispose();
	}
});

test("withoutCredentials drops userinfo from http(s) URLs and passwords elsewhere, keeping other URLs as they are", () => {
	assert.equal(withoutCredentials("https://ghp_token@github.com/acme/app.git"), "https://github.com/acme/app.git");
	assert.equal(withoutCredentials("http://u:p@example.com:8080/x.git"), "http://example.com:8080/x.git");
	assert.equal(withoutCredentials("ssh://git:pw@github.com/acme/app.git"), "ssh://git@github.com/acme/app.git");
	assert.equal(withoutCredentials("ssh://git@github.com/acme/app.git"), "ssh://git@github.com/acme/app.git");
	assert.equal(withoutCredentials("git@github.com:acme/app.git"), "git@github.com:acme/app.git");
	assert.equal(withoutCredentials("/srv/git/app.git"), "/srv/git/app.git");
	assert.equal(withoutCredentials("https://github.com/acme/app.git"), "https://github.com/acme/app.git");
});

test("commits in the Sandbox carry the host's git identity", async () => {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN, "app") },
		prepare: (cwd) => {
			makeRepo(cwd);
			git(cwd, "config", "user.name", "Ana O'Neil");
			git(cwd, "config", "user.email", "ana@example.com");
		},
	});
	try {
		const result = await h.callTool("bash", { command: "git commit -q --allow-empty -m id && git log -1 --format='%an <%ae>'" });
		assert.equal(result.text.trim(), "Ana O'Neil <ana@example.com>", result.text);
	} finally {
		await h.dispose();
	}
});
