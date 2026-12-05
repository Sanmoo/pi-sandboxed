// A temporary git repository with every kind of working-tree change, for the checkout copy (#9).
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** Runs git in `cwd` (with a fixed identity, ignoring the user's git config) and returns its trimmed stdout. */
export const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: gitEnv, encoding: "utf8" }).trim();

/**
 * Makes `cwd` a repository on branch `feat` with commits "one", "two", "three" and origin
 * https://github.com/acme/app.git; then a.txt modified, b.txt staged, gone.txt deleted, "new dir/untracked.txt"
 * untracked, and ignored .env, node_modules/dep/index.js and .codegraph/codegraph.db. c.txt is "c.txt v1\n".
 */
export function makeRepo(cwd: string) {
	git(cwd, "init", "-q", "-b", "feat");
	git(cwd, "remote", "add", "origin", "https://github.com/acme/app.git");
	writeFileSync(join(cwd, ".gitignore"), ".env\nnode_modules/\n.codegraph/\n");
	for (const name of ["a.txt", "b.txt", "c.txt", "gone.txt"]) writeFileSync(join(cwd, name), `${name} v1\n`);
	git(cwd, "add", ".");
	git(cwd, "commit", "-qm", "one");
	for (const n of ["two", "three"]) {
		writeFileSync(join(cwd, "a.txt"), `a.txt ${n}\n`);
		git(cwd, "commit", "-qam", n);
	}
	writeFileSync(join(cwd, "a.txt"), "a.txt modified\n");
	writeFileSync(join(cwd, "b.txt"), "b.txt staged\n");
	git(cwd, "add", "b.txt");
	rmSync(join(cwd, "gone.txt"));
	mkdirSync(join(cwd, "new dir"));
	writeFileSync(join(cwd, "new dir", "untracked.txt"), "untracked\n");
	writeFileSync(join(cwd, ".env"), "SECRET=1\n");
	mkdirSync(join(cwd, "node_modules/dep"), { recursive: true });
	writeFileSync(join(cwd, "node_modules/dep/index.js"), "x\n");
	mkdirSync(join(cwd, ".codegraph"));
	writeFileSync(join(cwd, ".codegraph/codegraph.db"), "index\n");
}
