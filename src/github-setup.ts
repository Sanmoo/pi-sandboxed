// `pi-sbx github-setup`: creates the repository's fine-grained token with the user, checks it, then saves it.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type GithubRepo, githubRepo, githubTokenFile } from "./github.ts";

/** Permissions the token page is prefilled with (spike #3); metadata: read is implied. */
const PERMISSIONS = { contents: "write", pull_requests: "write", issues: "write", actions: "write", workflows: "write", checks: "read" };

/**
 * One request per permission that needs it and changes nothing: an invalid body, run 0 or a read. GitHub answers
 * 403 when the token lacks the permission (or this repository), else a validation error, 404 or the data.
 * shortcut: the workflows probe was not tried on real GitHub (spike #3 only checked pushes); if it never 403s, a
 * missing workflows permission shows up at the first push of a workflow file.
 */
const PROBES: { permission: keyof typeof PERMISSIONS; method: string; path: string; body?: object }[] = [
	{ permission: "contents", method: "POST", path: "/git/refs", body: {} },
	// The contents API also needs contents: write, so it is probed only once that is known to be present.
	{ permission: "workflows", method: "PUT", path: "/contents/.github/workflows/pi-sbx-probe.yml", body: {} },
	{ permission: "pull_requests", method: "POST", path: "/pulls", body: {} },
	{ permission: "issues", method: "POST", path: "/issues", body: {} },
	{ permission: "actions", method: "POST", path: "/actions/runs/0/rerun" },
	// `gh pr checks`; readable without it on a public repository, where the probe passes as well.
	{ permission: "checks", method: "GET", path: "/commits/HEAD/check-runs" },
];

/** The fine-grained token creation page, prefilled for `repo` (the repository itself cannot be preselected). */
export function tokenPageUrl({ owner, repo }: GithubRepo): string {
	const params = new URLSearchParams({
		name: `pi-sbx ${repo}`.slice(0, 40),
		description: `pi-sbx: push, pull requests and issues from the Sandbox for ${owner}/${repo}`,
		target_name: owner,
		expires_in: "90",
		...PERMISSIONS,
	});
	return `https://github.com/settings/personal-access-tokens/new?${params}`;
}

/** Problems with `token` for `repo` (empty when it may be saved). */
export async function checkToken(token: string, { owner, repo }: GithubRepo): Promise<string[]> {
	const api = new URL(process.env.PI_SBX_GITHUB_API || "https://api.github.com");
	// Plain http only for a local fake (tests): anywhere else the token would cross the network in clear.
	if (api.protocol !== "https:" && !(api.protocol === "http:" && ["localhost", "127.0.0.1"].includes(api.hostname))) {
		throw new Error(`PI_SBX_GITHUB_API must be an https: URL, got ${api.origin}`);
	}
	const base = `${api.href.replace(/\/$/, "")}/repos/${owner}/${repo}`;
	const call = async (method: string, path: string, body?: object) => {
		const res = await fetch(base + path, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
				...(body && { "content-type": "application/json" }),
			},
			body: body && JSON.stringify(body),
		}).catch((error) => {
			throw new Error(`could not reach ${base}: ${error.cause?.message ?? error.message}`);
		});
		if (res.status === 401) throw new TokenError("the token is invalid or expired");
		if (res.status >= 500) throw new Error(`GitHub answered ${res.status} to ${method} ${path || "/"}; try again later`);
		return res.status;
	};
	try {
		const status = await call("GET", "");
		if (status === 403 || status === 404) return [`the token has no access to ${owner}/${repo}`];
		const missing: string[] = [];
		for (const probe of PROBES) {
			if (probe.permission === "workflows" && missing.length) continue;
			if ((await call(probe.method, probe.path, probe.body)) === 403) missing.push(`${probe.permission}: ${PERMISSIONS[probe.permission]}`);
		}
		return missing.map((p) => `missing permission ${p} (or ${owner}/${repo} is not among the token's repositories)`);
	} catch (error) {
		if (error instanceof TokenError) return [error.message];
		throw error;
	}
}

class TokenError extends Error {}

/** Reads one line from stdin without echo on a terminal; piped input is read as-is. Ctrl-C or Ctrl-D cancels. */
function readSecret(prompt: string): Promise<string> {
	const stdin = process.stdin;
	// Raw before the prompt, so nothing typed after it is echoed.
	if (stdin.isTTY) stdin.setRawMode(true);
	process.stdout.write(prompt);
	return new Promise((resolve, reject) => {
		let input = "";
		const done = (error?: Error) => {
			if (stdin.isTTY) stdin.setRawMode(false);
			stdin.off("data", onData);
			stdin.off("end", done);
			stdin.pause();
			if (stdin.isTTY) process.stdout.write("\n");
			error ? reject(error) : resolve(input.trim());
		};
		const onData = (chunk: string) => {
			for (const char of chunk) {
				if (char === "\u0003" || char === "\u0004") return done(new Error("cancelled; nothing saved"));
				if (char === "\r" || char === "\n") return done();
				if (char === "\u007f" || char === "\b") input = input.slice(0, -1);
				else input += char;
			}
		};
		stdin.setEncoding("utf8");
		stdin.on("data", onData);
		stdin.on("end", done);
		stdin.resume();
	});
}

/** Opens `url` in the browser, best-effort. */
function openBrowser(url: string) {
	const opener = process.platform === "darwin" ? "open" : "xdg-open";
	try {
		const child = spawn(opener, [url], { stdio: "ignore", detached: true });
		child.on("error", () => {});
		child.unref();
	} catch {}
}

export async function githubSetup(): Promise<number> {
	const repo = githubRepo(process.cwd());
	if (!repo) throw new Error("origin is not a GitHub repository; run github-setup in a checkout whose origin is on GitHub");
	const name = `${repo.owner}/${repo.repo}`;
	const url = tokenPageUrl(repo);
	console.log(`Create a fine-grained token for ${name} at:\n\n  ${url}\n`);
	console.log(`Under "Repository access", choose "Only select repositories" and pick ${name}; the rest is prefilled.`);
	openBrowser(url);
	const token = await readSecret("Paste the token (not shown): ");
	if (!token) throw new Error("no token given; nothing saved");
	const problems = await checkToken(token, repo);
	if (problems.length) {
		process.stderr.write(`pi-sbx: token not saved:\n${problems.map((p) => `  - ${p}\n`).join("")}`);
		return 1;
	}
	const file = githubTokenFile(repo);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	chmodSync(dirname(file), 0o700);
	// Created owner-only and exclusively ("wx": never through a symlink), then renamed over the old file in one step.
	const temp = join(dirname(file), `.tmp-${randomUUID()}`);
	try {
		writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	console.log(`Token for ${name} saved in ${file}.`);
	return 0;
}
