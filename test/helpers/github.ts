// A host checkout whose origin is on GitHub (pass `initCheckout` as Seam 1's `prepare`), and a pi-sbx config dir that may hold its token.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git-repo.ts";
import { tempDir } from "./temp.ts";

export const TOKEN = "github_pat_test0123456789abcdef";

/** Makes `cwd` a git checkout with one commit, whose origin is `origin`. */
export function initCheckout(cwd: string, origin = "https://github.com/acme/widget.git") {
	git(cwd, "init", "-q");
	git(cwd, "remote", "add", "origin", origin);
	writeFileSync(join(cwd, "README"), "widget\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-qm", "init");
}

/** A pi-sbx config dir; it holds acme/<repo>'s token file (owner-only) only when `token` is given. */
export function githubConfigDir(token?: string, repo = "widget"): string {
	const configDir = tempDir("config");
	if (token !== undefined) {
		mkdirSync(join(configDir, "github", "acme"), { recursive: true, mode: 0o700 });
		writeFileSync(join(configDir, "github", "acme", repo), `${token}\n`, { mode: 0o600 });
	}
	return configDir;
}
