// The host anchor of a Sandboxed subagent (ADR-0016): the disposable directory its session runs in. Not a checkout:
// it holds only the instructions file Pi would read at the target repository's root, so nothing else of the target
// (`.pi/` extensions, agents, settings) is ever loaded on the host. Its path is how the child finds its Sandbox.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { NO_HOOKS } from "./checkout.ts";
import { pidAlive } from "./registry.ts";

const run = promisify(execFile);

/** pi-sandboxed's directory in the user's cache. */
export function cacheDir(): string {
	const cache = process.env.XDG_CACHE_HOME;
	return join(cache && isAbsolute(cache) ? cache : join(homedir(), ".cache"), "pi-sbx");
}

export const anchorsDir = () => join(cacheDir(), "anchors");
/** Where the copies of the launches' `files` wait to be sent. */
const filesDir = () => join(cacheDir(), "files");

const real = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

/** Whether `path` is inside the anchors directory, an anchor already removed included. */
export function isAnchored(path: string): boolean {
	const dir = anchorsDir();
	return [dir, real(dir)].some((parent) => [resolve(path), real(path)].some((child) => child.startsWith(parent + sep)));
}

/** The names Pi reads in a directory, the first that is a file winning (`loadContextFileFromDir`). */
const INSTRUCTION_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

const git = async (repo: string, ...args: string[]) =>
	(await run("git", [...NO_HOOKS, ...args], { cwd: repo, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;

/** The content of file `path` in `commit`, following links within the commit only; undefined when it is not a file there. */
async function fileAt(repo: string, commit: string, path: string, hops = 0): Promise<Buffer | undefined> {
	const [mode, type, sha] = (await git(repo, "ls-tree", "--full-tree", commit, "--", path)).toString().split(/\s/);
	if (type !== "blob") return undefined;
	const content = await git(repo, "cat-file", "blob", sha!);
	if (mode !== "120000") return content;
	const link = content.toString();
	const target = posix.join(posix.dirname(path), link);
	// A link leaving the commit would name a host file.
	if (posix.isAbsolute(link) || target === ".." || target.startsWith("../") || hops >= 5) return undefined;
	return fileAt(repo, commit, target, hops + 1);
}

/** A new directory in `parent`, named after the `pi` holding it, so a crashed one's can be told apart. */
function ownDir(parent: string): string {
	mkdirSync(parent, { recursive: true });
	return mkdtempSync(join(parent, `${process.pid}-`));
}

export const createFilesDir = () => ownDir(filesDir());

export async function createAnchor(repo: string, commit: string): Promise<string> {
	const anchor = realpathSync(ownDir(anchorsDir()));
	try {
		for (const name of INSTRUCTION_FILES) {
			const content = await fileAt(repo, commit, name);
			if (content === undefined) continue;
			writeFileSync(join(anchor, name), content);
			break;
		}
		return anchor;
	} catch (error) {
		removeAnchor(anchor);
		throw error;
	}
}

/** Removes the anchors and `files` copies a `pi` that died left behind, told by the PID in their names. */
export function removeDeadLeftovers(): void {
	for (const parent of [anchorsDir(), filesDir()]) {
		let names: string[];
		try {
			names = readdirSync(parent);
		} catch {
			continue;
		}
		for (const name of names) {
			const pid = Number(/^(\d+)-/.exec(name)?.[1]);
			if (pid && !pidAlive(pid)) rmSync(join(parent, name), { recursive: true, force: true });
		}
	}
}

export const removeAnchor = (anchor: string) => rmSync(anchor, { recursive: true, force: true });
