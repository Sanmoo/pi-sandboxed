// Seam 3: `pi-sbx github-setup` run as a process against a fake GitHub API served locally.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { initCheckout, TOKEN } from "../helpers/github.ts";
import { tempDir } from "../helpers/temp.ts";

const repoRoot = join(import.meta.dirname, "../..");
const ALL = ["contents", "pull_requests", "issues", "actions", "workflows", "checks"];

interface FakeToken {
	/** Repositories (`owner/repo`) the token was given. */
	repos: string[];
	/** Permissions it holds on them (write implies read). */
	permissions: string[];
}

/** Permission each probe needs on the fake, by `METHOD path` (relative to /repos/acme/widget); its status when allowed. */
const probes: Record<string, [string, number]> = {
	"GET ": ["metadata", 200],
	"POST /git/refs": ["contents", 422],
	"PUT /contents/.github/workflows/pi-sbx-probe.yml": ["workflows", 422],
	"POST /pulls": ["pull_requests", 422],
	"POST /issues": ["issues", 422],
	"POST /actions/runs/0/rerun": ["actions", 404],
	"GET /commits/HEAD/check-runs": ["checks", 200],
};

/** A fake GitHub API knowing one token; records every request it gets. */
async function fakeGithub(token: FakeToken) {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		const key = `${req.method} ${req.url}`;
		requests.push(key);
		const send = (status: number, headers: Record<string, string> = {}) => {
			res.writeHead(status, { "content-type": "application/json", ...headers });
			res.end(JSON.stringify({ message: String(status) }));
		};
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401);
		const match = /^(\w+) \/repos\/([^/]+\/[^/]+)(.*)$/.exec(key);
		const probe = match && probes[`${match[1]} ${match[3]}`];
		if (!probe) return send(404);
		if (!token.repos.includes(match[2])) return send(404);
		const [permission, status] = probe;
		// The workflows probe writes contents too, as GitHub's contents API does.
		const needs = permission === "workflows" ? ["contents", "workflows"] : permission === "metadata" ? [] : [permission];
		const missing = needs.filter((p) => !token.permissions.includes(p));
		if (missing.length) return send(403, { "x-accepted-github-permissions": missing.map((p) => `${p}=write`).join("; ") });
		send(status);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() };
}

interface Run {
	status: number | null;
	stdout: string;
	stderr: string;
	/** The token file's path under the config dir. */
	tokenFile: string;
	/** URLs given to the fake xdg-open/open. */
	opened: string[];
	requests: string[];
}

interface SetupOptions {
	/** Called with the token file's path before the command runs. */
	prepare?: (tokenFile: string) => void;
	/** PI_SBX_GITHUB_API instead of the fake's URL. */
	api?: string;
	/** Run under a terminal (`script`), typing `input` once the prompt shows. */
	tty?: boolean;
}

/** Runs `pi-sbx github-setup` in a checkout whose origin is `origin`, typing `input` on stdin. */
async function runSetup(
	input: string,
	token: FakeToken,
	origin = "git@github.com:acme/widget.git",
	{ prepare, api, tty }: SetupOptions = {},
): Promise<Run> {
	const home = tempDir("github-setup");
	const cwd = join(home, "checkout");
	mkdirSync(cwd);
	if (origin) initCheckout(cwd, origin);
	const binDir = join(home, "bin");
	mkdirSync(binDir);
	const openedLog = join(home, "opened.log");
	for (const opener of ["xdg-open", "open"]) {
		writeFileSync(join(binDir, opener), `#!/bin/sh\necho "$1" >> ${JSON.stringify(openedLog)}\n`);
		chmodSync(join(binDir, opener), 0o755);
	}
	const github = await fakeGithub(token);
	const configDir = join(home, "config");
	const tokenFile = join(configDir, "github/acme/widget");
	prepare?.(tokenFile);
	try {
		const command = [process.execPath, join(repoRoot, "bin/pi-sbx.js"), "github-setup"];
		const [file, ...args] = tty ? ["script", "-qec", command.map((a) => `'${a}'`).join(" "), "/dev/null"] : command;
		const child = spawn(file, args, {
			cwd,
			env: { PATH: `${binDir}:${process.env.PATH}`, HOME: home, PI_SBX_CONFIG_DIR: configDir, PI_SBX_GITHUB_API: api ?? github.url },
			// A terminal never sends EOF: a key that is not handled would otherwise hang the test.
			...(tty && { timeout: 10_000 }),
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
			// Typed only once raw mode is on (it is set before the prompt is written), as a user would.
			if (tty && stdout.includes("Paste the token") && input) child.stdin.write(input), (input = "");
		});
		child.stderr.on("data", (d) => (stderr += d));
		if (!tty) child.stdin.end(input);
		const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
		const opened = existsSync(openedLog) ? readFileSync(openedLog, "utf8").trim().split("\n") : [];
		return { status, stdout, stderr, tokenFile, opened, requests: github.requests };
	} finally {
		github.close();
	}
}

const fullToken: FakeToken = { repos: ["acme/widget"], permissions: ALL };

test("github-setup opens and prints the prefilled token page for the origin's repository", async () => {
	const r = await runSetup(`${TOKEN}\n`, fullToken);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.opened.length, 1);
	const url = new URL(r.opened[0]);
	assert.equal(`${url.origin}${url.pathname}`, "https://github.com/settings/personal-access-tokens/new");
	assert.equal(url.searchParams.get("target_name"), "acme");
	assert.match(url.searchParams.get("name") ?? "", /widget/);
	for (const p of ["contents", "pull_requests", "issues", "actions", "workflows"]) assert.equal(url.searchParams.get(p), "write", p);
	assert.equal(url.searchParams.get("checks"), "read");
	assert.ok(r.stdout.includes(r.opened[0]), "the URL is printed too");
	assert.match(r.stdout, /Only select repositories.*acme\/widget/);
});

test("a valid token is saved owner-only in github/<owner>/<repo>, without echoing it", async () => {
	const r = await runSetup(`${TOKEN}\n`, fullToken);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(readFileSync(r.tokenFile, "utf8").trim(), TOKEN);
	assert.equal(statSync(r.tokenFile).mode & 0o777, 0o600);
	assert.equal(statSync(join(r.tokenFile, "..")).mode & 0o777, 0o700);
	assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), "the token is never printed");
	const known = Object.keys(probes).map((k) => k.replace(" ", " /repos/acme/widget"));
	assert.deepEqual(r.requests.filter((req) => !known.includes(req)), [], "only the non-mutating probes");
});

test("an invalid token is not saved and the message says so", async () => {
	const r = await runSetup("github_pat_wrong\n", fullToken);
	assert.notEqual(r.status, 0);
	assert.equal(existsSync(r.tokenFile), false);
	assert.match(r.stderr, /invalid|expired/i);
});

test("a token without access to the repository is not saved", async () => {
	const r = await runSetup(`${TOKEN}\n`, { repos: ["acme/other"], permissions: ALL });
	assert.notEqual(r.status, 0);
	assert.equal(existsSync(r.tokenFile), false);
	assert.match(r.stderr, /acme\/widget/);
});

test("a token missing a permission is not saved and the message names what is missing", async () => {
	for (const missing of ALL) {
		const r = await runSetup(`${TOKEN}\n`, { repos: ["acme/widget"], permissions: ALL.filter((p) => p !== missing) });
		assert.notEqual(r.status, 0, missing);
		assert.equal(existsSync(r.tokenFile), false, missing);
		assert.match(r.stderr, new RegExp(`${missing}: (write|read)`), missing);
		for (const other of ALL.filter((p) => p !== missing)) assert.doesNotMatch(r.stderr, new RegExp(`${other}:`), `${missing} only`);
	}
});

test("without a GitHub origin github-setup ends with a clear error, before asking for a token", async () => {
	for (const origin of ["https://gitlab.com/acme/widget.git", ""]) {
		const r = await runSetup(`${TOKEN}\n`, fullToken, origin);
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /^pi-sbx: .*origin.*GitHub/m);
		assert.deepEqual(r.opened, []);
		assert.deepEqual(r.requests, []);
	}
});

test("an empty token is refused", async () => {
	const r = await runSetup("\n", fullToken);
	assert.notEqual(r.status, 0);
	assert.equal(existsSync(r.tokenFile), false);
	assert.deepEqual(r.requests, []);
});

test("the token replaces an existing file atomically: owner-only, never written through a symlink", async () => {
	const elsewhere = join(tempDir("elsewhere"), "victim");
	writeFileSync(elsewhere, "untouched\n", { mode: 0o644 });
	for (const prepare of [
		(file: string) => (mkdirSync(join(file, ".."), { recursive: true }), writeFileSync(file, "old\n", { mode: 0o644 })),
		(file: string) => (mkdirSync(join(file, ".."), { recursive: true }), symlinkSync(elsewhere, file)),
	]) {
		const r = await runSetup(`${TOKEN}\n`, fullToken, undefined, { prepare });
		assert.equal(r.status, 0, r.stderr);
		assert.ok(lstatSync(r.tokenFile).isFile());
		assert.equal(statSync(r.tokenFile).mode & 0o777, 0o600);
		assert.equal(readFileSync(r.tokenFile, "utf8").trim(), TOKEN);
		assert.equal(readFileSync(elsewhere, "utf8"), "untouched\n");
	}
});

test("a GitHub API URL that is not https (other than localhost) is refused before the token is sent", async () => {
	const r = await runSetup(`${TOKEN}\n`, fullToken, undefined, { api: "http://example.invalid" });
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /https/);
	assert.equal(existsSync(r.tokenFile), false);
});

test("on a terminal, Enter submits the token, and Ctrl-D or Ctrl-C aborts without saving", async () => {
	const ok = await runSetup(`${TOKEN}\r`, fullToken, undefined, { tty: true });
	assert.equal(ok.status, 0, ok.stdout);
	assert.equal(readFileSync(ok.tokenFile, "utf8").trim(), TOKEN);
	assert.ok(!ok.stdout.includes(TOKEN), "not echoed");
	for (const key of ["\u0004", "\u0003"]) {
		const r = await runSetup(`${TOKEN}${key}`, fullToken, undefined, { tty: true });
		assert.notEqual(r.status, 0, JSON.stringify(key));
		assert.equal(existsSync(r.tokenFile), false, JSON.stringify(key));
		assert.deepEqual(r.requests, [], JSON.stringify(key));
	}
});
