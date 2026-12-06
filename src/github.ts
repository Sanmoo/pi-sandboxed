// The session's GitHub credential: a fine-grained token per repository in the user's config dir
// (`github/<owner>/<repo>`), handed to each Sandbox command as GH_TOKEN. Git reads it through a credential
// helper configured in the command's environment, so the token is never written to a Sandbox file.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config.ts";

export interface GithubRepo {
	owner: string;
	repo: string;
}

const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** owner/repo of a GitHub remote URL (https, ssh or scp-like); undefined for any other remote. */
export function parseGithubRemote(url: string): GithubRepo | undefined {
	const match = GITHUB_REMOTE.exec(url.trim());
	// Both name a path under the config dir: no `.` or `..`.
	if (!match || [match[1], match[2]].some((part) => /^\.+$/.test(part))) return undefined;
	return { owner: match[1], repo: match[2] };
}

/** owner/repo of the host checkout's `origin`; undefined when `cwd` is not a checkout or origin is not on GitHub. */
export function githubRepo(cwd: string): GithubRepo | undefined {
	try {
		const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return parseGithubRemote(url);
	} catch {
		return undefined;
	}
}

/** Where `pi-sbx github-setup` keeps the token of a repository (owner-only permissions). */
export function githubTokenFile({ owner, repo }: GithubRepo): string {
	return join(configDir(), "github", owner, repo);
}

function readToken(repo: GithubRepo): string | undefined {
	const file = githubTokenFile(repo);
	return (existsSync(file) && readFileSync(file, "utf8").trim()) || undefined;
}

// The origin does not change during a session; the token file is reread so a new token applies at once.
const repos = new Map<string, GithubRepo | undefined>();
function cachedRepo(cwd: string): GithubRepo | undefined {
	if (!repos.has(cwd)) repos.set(cwd, githubRepo(cwd));
	return repos.get(cwd);
}

/** git asks it for credentials; it answers with $GH_TOKEN, which only exists in the command's environment. */
const CREDENTIAL_HELPER = `!f() { [ "$1" = get ] || return 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f`;

/**
 * Variables for one Sandbox command: GH_TOKEN, the git credential helper, and SSH GitHub URLs rewritten to HTTPS
 * (the Sandbox has no SSH key, the token only works over HTTPS); none without a token.
 */
export function githubEnv(cwd: string): Record<string, string> {
	const repo = cachedRepo(cwd);
	const token = repo && readToken(repo);
	if (!token) return {};
	return {
		GH_TOKEN: token,
		GIT_CONFIG_COUNT: "3",
		GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
		GIT_CONFIG_VALUE_0: CREDENTIAL_HELPER,
		GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
		GIT_CONFIG_VALUE_1: "git@github.com:",
		GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf",
		GIT_CONFIG_VALUE_2: "ssh://git@github.com/",
	};
}

/**
 * The credential's state, for the setup log. A GitHub origin without a token throws: the session does not open
 * rather than run an agent that cannot push or open PRs (ADR-0005).
 */
export function githubCredentialStatus(cwd: string): string {
	const repo = cachedRepo(cwd);
	if (!repo) return "origin is not on GitHub; no credential";
	const name = `${repo.owner}/${repo.repo}`;
	if (!readToken(repo)) throw new Error(`no GitHub token for ${name}; run \`pi-sbx github-setup\` in this checkout first`);
	return `token for ${name}`;
}
