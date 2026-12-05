// A host checkout whose origin is on GitHub, and a pi-sbx config dir that may hold its token.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp.ts";

export const TOKEN = "github_pat_test0123456789abcdef";

/** A checkout of acme/widget; the token file is written (owner-only) only when `token` is given. */
export function githubCheckout(token?: string, origin = "https://github.com/acme/widget.git") {
	const cwd = tempDir("checkout");
	execFileSync("git", ["init", "-q", cwd]);
	execFileSync("git", ["-C", cwd, "remote", "add", "origin", origin]);
	const configDir = tempDir("config");
	if (token !== undefined) {
		mkdirSync(join(configDir, "github", "acme"), { recursive: true, mode: 0o700 });
		writeFileSync(join(configDir, "github", "acme", "widget"), `${token}\n`, { mode: 0o600 });
	}
	return { cwd, configDir };
}
