// The user's checkout entering a new Sandbox: one tar with the current branch's history plus the working-tree
// files that differ from it (and the configured `carry` paths), cloned into /workspace with the host's git identity;
// then the post-copy command. Alongside, how far the copied branch is behind its upstream. A `BranchRequest` copies
// chosen commits instead, and nothing of the working tree.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SandboxAdapter } from "./adapter.ts";
import { carryPostCopyError, readConfig } from "./config.ts";
import type { SetupLog } from "./setup.ts";
import { quote } from "./shell.ts";

export interface CheckoutSource {
	/** Host directory the session runs in; its git repository is what gets copied. */
	cwd: string;
	/** Copy only the last `depth` commits (`pi-sbx --depth <n>`). */
	depth?: number;
	/** Ignored paths, relative to the repository root, copied anyway (e.g. a code index). */
	carry?: string[];
	/** Commands run in order in /workspace after the copy; a failure is only a warning. */
	postCopy?: string[];
	/** Copy these commits of `cwd`'s repository instead of the checkout; `depth` and `carry` then do not apply. */
	request?: BranchRequest;
}

export interface BranchRequest {
	/** The branch /workspace is on; the host need not have it. */
	branch: string;
	/** Where `branch` starts: any commit of the repository. */
	commit: string;
	/** Other local branches the Sandbox gets: name to commit. */
	refs?: Record<string, string>;
}

/**
 * The checkout source of a session in `cwd`: `--depth` from the launcher; `carry` (without repeats) and `postCopy`
 * from the user config, then from the project config (`project`, already validated); an empty `postCopy` runs nothing.
 */
export function checkoutSource(cwd: string, project: { carry?: string[]; postCopy?: string } = {}): CheckoutSource {
	const { carry, postCopy } = readConfig();
	const invalid = carryPostCopyError({ carry, postCopy });
	if (invalid) throw new Error(`pi-sbx config: ${invalid}`);
	const depth = process.env.PI_SBX_DEPTH ? Number(process.env.PI_SBX_DEPTH) : undefined;
	return {
		cwd,
		depth,
		carry: [...new Set([...(carry ?? []), ...(project.carry ?? [])])],
		postCopy: [postCopy, project.postCopy].filter((command): command is string => !!command),
	};
}

/** Where the tar is extracted in the Sandbox; paths are relative to `/` (see `quotedFromRoot` in tools/remote.ts). */
const STAGING = "tmp/pi-sbx-checkout";
const HISTORY_BUNDLE = ".pi-sbx-history.bundle";
const HISTORY_SHALLOW = ".pi-sbx-history.git";
const DELETED = ".pi-sbx-deleted";

/** Git options for host calls that must not run the repository's hooks (a versioned `core.hooksPath`). */
export const NO_HOOKS = ["-c", "core.hooksPath="];

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
	(await run("git", [...NO_HOOKS, ...args], { cwd, maxBuffer: 256 * 1024 * 1024 })).stdout;
const gitOrUndefined = (cwd: string, ...args: string[]) => git(cwd, ...args).then((out) => out.trim(), () => undefined);
const nulList = (out: string) => out.split("\0").filter(Boolean);

/** Sends the tar file `path` into `directory` of the Sandbox. */
export function sendArchive(adapter: SandboxAdapter, id: string, path: string, directory: string): Promise<void> {
	// A send that rejects without reading it (a Sandbox destroyed meanwhile) leaves its error to us, not to the process.
	const archive = createReadStream(path).on("error", () => {});
	return adapter.send(id, archive, directory).finally(() => archive.destroy());
}

/** What goes to the Sandbox and what is done with it there; script paths are relative to `/`. */
interface Staged {
	/** `tar` arguments naming what goes. */
	tar: string[];
	/** Makes /workspace's repository. */
	init: string;
	/** Run after `origin` and the identity are set. */
	apply: string[];
	what: string;
}

/** The current branch's history plus the working-tree files that differ from it, and `carry`. */
async function stageCheckout(root: string, source: CheckoutSource, temp: string, log: SetupLog): Promise<Staged> {
	const staging = join(temp, "staging");
	const head = await gitOrUndefined(root, "rev-parse", "--verify", "-q", "HEAD");
	const branch = await gitOrUndefined(root, "symbolic-ref", "-q", "--short", "HEAD");

	// History: a bundle of the branch, or a shallow bare clone (bundles cannot be shallow).
	let history: string | undefined;
	if (head && source.depth) {
		history = HISTORY_SHALLOW;
		const only = branch ? ["--branch", branch] : [];
		await git(root, "clone", "-q", "--bare", "--no-local", "--single-branch", "--depth", String(source.depth), ...only, root, join(staging, history));
	} else if (head) {
		history = HISTORY_BUNDLE;
		await git(root, "bundle", "create", "-q", join(staging, history), "HEAD", ...(branch ? [`refs/heads/${branch}`] : []));
	}

	// Working-tree files that differ from HEAD (staged or not), and untracked ones outside .gitignore.
	const changed = nulList(head ? await git(root, "diff", "--name-only", "-z", "--no-renames", "HEAD") : await git(root, "ls-files", "-z", "--cached"));
	const untracked = nulList(await git(root, "ls-files", "-z", "--others", "--exclude-standard"));
	const present = (path: string) => existsSync(join(root, path));
	const deleted = changed.filter((path) => !present(path));
	const carried = (source.carry ?? []).filter(present);
	const missing = (source.carry ?? []).filter((path) => !present(path));
	const files = [...changed.filter(present), ...untracked, ...carried];
	if (deleted.length > 0) writeFileSync(join(staging, DELETED), `${deleted.join("\0")}\0`);
	writeFileSync(join(temp, "files"), files.map((f) => `${f}\0`).join(""));

	const extra = [...carried, ...missing.map((path) => `${path} (missing, skipped)`)];
	log(`pi-sbx · extra paths: ${extra.length > 0 ? extra.join(", ") : "none"}`);

	const meta = [history, deleted.length > 0 ? DELETED : undefined].filter((name) => name !== undefined);
	const q = quote(STAGING);
	const what = `${branch ?? (head ? "detached HEAD" : "no commits")}${source.depth && head ? `, depth ${source.depth}` : ""}`;
	return {
		tar: ["-C", staging, ...meta, "-C", root, "--null", "-T", join(temp, "files")],
		init: history
			? `git -c advice.detachedHead=false clone -q ${q}/${history} workspace && git -C workspace remote remove origin`
			: "git init -q workspace",
		apply: [
			history && branch ? `git -C workspace update-ref ${quote(`refs/pi-sbx/synced/${branch}`)} HEAD` : "",
			deleted.length > 0 ? `while IFS= read -r -d '' f; do rm -f -- "workspace/$f"; done < ${q}/${DELETED}` : "",
			`rm -rf ${q}/${HISTORY_BUNDLE} ${q}/${HISTORY_SHALLOW} ${q}/${DELETED}`,
			`cp -a ${q}/. workspace/`,
		],
		what: `${what}, ${files.length - carried.length} changed or untracked files`,
	};
}

/** The requested commits with their history, each becoming a local branch with its sync baseline. */
async function stageBranches(root: string, { branch, commit, refs }: BranchRequest, staging: string): Promise<Staged> {
	const branches = await Promise.all(
		Object.entries({ ...refs, [branch]: commit }).map(async ([name, rev]) => ({
			name,
			sha: (await git(root, "rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`)).trim(),
		})),
	);
	// A bundle only takes named refs: temporary ones, gone whether or not it works.
	const prefix = `refs/pi-sbx/copy/${randomUUID()}`;
	const temporary = branches.map((_, i) => `${prefix}/${i}`);
	try {
		for (const [i, { sha }] of branches.entries()) await git(root, "update-ref", temporary[i], sha);
		await git(root, "bundle", "create", "-q", join(staging, HISTORY_BUNDLE), ...temporary);
	} finally {
		for (const ref of temporary) await git(root, "update-ref", "-d", ref);
	}
	const updates = branches
		.flatMap(({ name, sha }) => [`create refs/heads/${name} ${sha}\n`, `create refs/pi-sbx/synced/${name} ${sha}\n`])
		.join("");
	const format = branches[0].sha.length === 64 ? " --object-format=sha256" : "";
	return {
		tar: ["-C", staging, HISTORY_BUNDLE],
		init: `git init -q${format} workspace && git -C workspace bundle unbundle ../${quote(STAGING)}/${HISTORY_BUNDLE} >/dev/null`,
		apply: [
			`printf %s ${quote(updates)} | git -C workspace update-ref --stdin`,
			`git -C workspace symbolic-ref HEAD ${quote(`refs/heads/${branch}`)}`,
			"git -C workspace reset -q --hard",
		],
		what: branches.map(({ name, sha }) => `${name} at ${sha.slice(0, 7)}`).join(", "),
	};
}

/**
 * Copies the checkout into a just-created Sandbox, then runs the post-copy command. Only a new Sandbox gets it:
 * reattaching an existing one never calls this.
 *
 * Records the sync baseline for the outgoing sync: `refs/pi-sbx/synced/<branch>` in the Sandbox's repository points
 * at the copied commit, which the host already has.
 */
export async function copyCheckout(adapter: SandboxAdapter, id: string, source: CheckoutSource, log: SetupLog) {
	log("pi-sbx · checkout…");
	const root = await gitOrUndefined(source.cwd, "rev-parse", "--show-toplevel");
	if (!root) {
		if (source.request) throw new Error(`${source.cwd} is not a git repository`);
		log(`pi-sbx · checkout: skipped, ${source.cwd} is not a git repository`);
		return;
	}
	const temp = mkdtempSync(join(tmpdir(), "pi-sbx-checkout-"));
	try {
		const staging = join(temp, "staging");
		mkdirSync(staging);
		// The stored URL: `remote get-url` applies the host's insteadOf rules, which are not the Sandbox's.
		const origin = await gitOrUndefined(root, "config", "--get", "remote.origin.url");
		// The Sandbox has no git identity of its own; the agent's commits are the user's.
		const identity = { "user.name": await gitOrUndefined(root, "config", "user.name"), "user.email": await gitOrUndefined(root, "config", "user.email") };
		const staged = source.request ? await stageBranches(root, source.request, staging) : await stageCheckout(root, source, temp, log);

		const tar = join(temp, "checkout.tar");
		await run("tar", ["-cf", tar, ...staged.tar]);
		await sendArchive(adapter, id, tar, `/${STAGING}`);

		const script = [
			"set -e",
			staged.init,
			origin ? `git -C workspace remote add origin ${quote(withoutCredentials(origin))}` : "",
			...Object.entries(identity).map(([key, value]) => (value ? `git -C workspace config ${key} ${quote(value)}` : "")),
			...staged.apply,
			`rm -rf ${quote(STAGING)}`,
		].filter(Boolean);
		const result = await execCollect(adapter, id, script.join("\n"), "/");
		if (result.exitCode !== 0) throw new Error(`applying the checkout failed (exit ${result.exitCode}): ${result.output}`);

		log(`pi-sbx · checkout: ${formatSize(statSync(tar).size)} (${staged.what})`);
	} catch (error) {
		log(`pi-sbx · checkout: failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		throw error;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}

	for (const command of source.postCopy ?? []) {
		log(`pi-sbx · post-copy: ${command}…`);
		const { exitCode, output } = await execCollect(adapter, id, command, "/workspace");
		if (exitCode === 0) log(`pi-sbx · post-copy: ${command}: ok`);
		else log(`pi-sbx · post-copy: ${command}: failed (exit ${exitCode}), continuing: ${output}`, "warning");
	}
}

/** Past this a fetch of `origin` is given up, so it never holds up the Sandbox's creation or the end of a turn for long. */
export const FETCH_TIMEOUT_MS = 10_000;

/**
 * Fetches `origin` on the host and tells how many commits the current branch is behind its upstream; undefined when
 * it is not behind or that cannot be known (detached HEAD, no upstream, no `origin`, no network or credentials).
 * Only fetches: no ref of the user's branches moves.
 */
export async function behindUpstreamNotice(cwd: string): Promise<string | undefined> {
	// Like the outgoing sync's fetch: a credential prompt would hang the session's opening.
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	const quiet = (...args: string[]) =>
		run("git", args, { cwd, env, timeout: FETCH_TIMEOUT_MS }).then(({ stdout }) => stdout.trim(), () => undefined);
	const branch = await quiet("symbolic-ref", "-q", "--short", "HEAD");
	const upstream = branch && (await quiet("rev-parse", "--abbrev-ref", "@{upstream}"));
	if (!upstream || (await quiet("fetch", "-q", "origin")) === undefined) return undefined;
	const behind = Number(await quiet("rev-list", "--count", "HEAD..@{upstream}"));
	if (!(behind > 0)) return undefined;
	return (
		`${branch} is ${behind} commit${behind === 1 ? "" : "s"} behind ${upstream}: the Sandbox was created from the local ${branch}, ` +
		`without them. To work on the latest, run \`git fetch\` in the Sandbox and base your work on ${upstream}.`
	);
}

/**
 * `url` without the credentials a host may keep in it (`https://user:token@…`): http(s) loses all userinfo (a
 * token can be the user name), other URLs only the password (`ssh://git@…` needs its user). Non-URLs are unchanged.
 */
export function withoutCredentials(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return url; // scp-like `git@host:path` or a local path: no password possible
	}
	if (!parsed.password && !(parsed.username && /^https?:$/.test(parsed.protocol))) return url;
	parsed.password = "";
	if (/^https?:$/.test(parsed.protocol)) parsed.username = "";
	return parsed.href;
}

/** Runs a command, keeping the last 2000 characters of its output. */
async function execCollect(adapter: SandboxAdapter, id: string, command: string, cwd: string) {
	let output = "";
	const { exitCode } = await adapter.exec(id, command, { cwd, env: {}, onData: (d) => (output = (output + d).slice(-2000)) });
	return { exitCode, output: output.trim() };
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
