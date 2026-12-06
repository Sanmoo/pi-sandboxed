import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { githubRepo, parseGithubRemote } from "../../src/github.ts";
import { createExtension } from "../../src/index.ts";
import { githubConfigDir, initCheckout, TOKEN } from "../helpers/github.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

test("owner/repo is read from GitHub origin URLs in every usual form", () => {
	const widget = { owner: "acme", repo: "widget" };
	for (const url of [
		"https://github.com/acme/widget.git",
		"https://github.com/acme/widget",
		"https://user@github.com/acme/widget.git/",
		"git@github.com:acme/widget.git",
		"ssh://git@github.com/acme/widget",
	]) {
		assert.deepEqual(parseGithubRemote(`${url}\n`), widget, url);
	}
	assert.deepEqual(parseGithubRemote("git@github.com:acme/my.repo.git"), { owner: "acme", repo: "my.repo" });
	for (const url of ["https://gitlab.com/acme/widget.git", "https://github.com/acme/..", "/srv/git/widget.git"]) {
		assert.equal(parseGithubRemote(url), undefined, url);
	}
	const checkout = tempDir("checkout");
	initCheckout(checkout, "git@github.com:acme/widget.git");
	assert.deepEqual(githubRepo(checkout), widget);
	assert.equal(githubRepo(tempDir("no-git")), undefined);
});

async function withSession(
	token: string | undefined,
	body: (h: Seam1, adapter: ReturnType<typeof createTempDirAdapter>) => Promise<void>,
	origin?: string,
	prepare?: (cwd: string) => void,
) {
	const adapter = createTempDirAdapter();
	const configDir = githubConfigDir(token);
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		prepare: (cwd) => {
			initCheckout(cwd, origin);
			prepare?.(cwd);
		},
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: configDir },
	});
	try {
		await body(h, adapter);
	} finally {
		await h.dispose();
	}
}

const CREDENTIAL_FILL = "printf 'protocol=https\\nhost=github.com\\npath=acme/widget.git\\n\\n' | git credential fill";

test("with a token, each command gets GH_TOKEN and git gets it from the credential helper, never from a file", async () => {
	await withSession(TOKEN, async (h, adapter) => {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /github: .*token.*acme\/widget/.test(line)), log.join("\n"));
		assert.ok(!log.some((line) => line.includes(TOKEN)), "the token is never logged");

		assert.equal((await h.callTool("bash", { command: 'echo "$GH_TOKEN"' })).text.trim(), TOKEN);
		const fill = await h.callTool("bash", { command: CREDENTIAL_FILL });
		assert.equal(fill.isError, false, fill.text);
		assert.match(fill.text, new RegExp(`^password=${TOKEN}$`, "m"));

		const grep = spawnSync("grep", ["-rlF", TOKEN, adapter.hostPath("sbx-1", "")], { encoding: "utf8" });
		assert.equal(grep.status, 1, `no Sandbox file holds the token: ${grep.stdout}${grep.stderr}`);
	});
});

test("with a token, an SSH GitHub origin is reached over HTTPS, without changing the stored remote URL", async () => {
	await withSession(
		TOKEN,
		async (h) => {
			const result = await h.callTool("bash", {
				command: "git config remote.origin.url; git ls-remote --get-url origin; git ls-remote --get-url ssh://git@github.com/acme/widget.git",
			});
			assert.equal(result.isError, false, result.text);
			assert.deepEqual(result.text.trim().split("\n"), [
				"git@github.com:acme/widget.git",
				"https://github.com/acme/widget.git",
				"https://github.com/acme/widget.git",
			]);
		},
		"git@github.com:acme/widget.git",
	);
});

test("the Sandbox gets origin's stored URL, not the host's insteadOf rewrite of it", async () => {
	await withSession(
		TOKEN,
		async (h) => {
			const result = await h.callTool("bash", { command: "git config remote.origin.url" });
			assert.equal(result.text.trim(), "https://github.com/acme/widget.git");
		},
		"https://github.com/acme/widget.git",
		(cwd) => spawnSync("git", ["-C", cwd, "config", "url.git@github.com:.insteadOf", "https://github.com/"]),
	);
});

test("without a token for a GitHub origin the session does not open, creates no Sandbox and points to pi-sbx github-setup", async () => {
	await withSession(undefined, async (h, adapter) => {
		const errors = h.ui.notifications.filter((n) => n.type === "error").map((n) => n.message).join("\n");
		assert.match(errors, /session does not open: no GitHub token for acme\/widget.*pi-sbx github-setup/);
		assert.equal(h.shutdowns(), 1);
		assert.deepEqual(await adapter.list(), []);
	});
});

test("an origin that is not on GitHub needs no token: the session opens without credential", async () => {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		prepare: (cwd) => initCheckout(cwd, "https://gitlab.com/acme/widget.git"),
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir() },
	});
	try {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /github: origin is not on GitHub/.test(line)), log.join("\n"));
		assert.match(log.at(-1)!, /ready in/);
		const result = await h.callTool("bash", { command: 'echo "[${GH_TOKEN-unset}] [${GIT_CONFIG_COUNT-unset}]"' });
		assert.equal(result.text.trim(), "[unset] [unset]");
	} finally {
		await h.dispose();
	}
});

test("a resumed session that reattaches its Sandbox logs the credential state and still injects the token", async () => {
	const adapter = createTempDirAdapter();
	const open = (sessionFile?: string) =>
		startSeam1({
			extensions: [createExtension({ double: adapter })],
			prepare: (cwd) => initCheckout(cwd),
			persist: true,
			sessionFile,
			env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN) },
		});
	const first = await open();
	await first.callTool("bash", { command: "true" }); // Pi writes the session file once it has a message
	await first.dispose();
	const h = await open(first.sessionFile);
	try {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /sandbox: reattached sbx-1/.test(line)), log.join("\n"));
		assert.ok(log.some((line) => /github: token for acme\/widget/.test(line)), log.join("\n"));
		assert.equal((await h.callTool("bash", { command: 'echo "$GH_TOKEN"' })).text.trim(), TOKEN);
	} finally {
		await h.dispose();
	}
});
