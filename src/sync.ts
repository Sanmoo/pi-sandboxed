// Code leaving the Sandbox: after every turn, the Sandbox's new commits are fetched into the user's repository under
// `refs/sbx/<session>/<branch>` (which `git log sbx/<session>/<branch>` resolves), never a branch, so the user's
// checkout and branches are never touched. A root session's children share its Sandbox and do not sync it. Host git
// calls run without the repository's hooks, which moving a ref would fire.
import { execFile } from "node:child_process";
import { createWriteStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import { FETCH_TIMEOUT_MS, NO_HOOKS } from "./checkout.ts";
import { type SandboxConnection, WORKSPACE } from "./sandbox.ts";
import { errorMessage, setupLog } from "./setup.ts";
import { quote } from "./shell.ts";
import { unlessAborted, within } from "./wait.ts";

const run = promisify(execFile);
// A credential prompt would hang the turn: `git fetch origin` uses only what needs no terminal.
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
const git = async (cwd: string, signal: AbortSignal | undefined, ...args: string[]) =>
	(await run("git", [...NO_HOOKS, ...args], { cwd, env: gitEnv, signal, maxBuffer: 64 * 1024 * 1024 })).stdout;

export interface SyncRequest {
	/** The host checkout that gets the commits. */
	repo: string;
	/** Refs land in `refs/sbx/<prefix>/<branch>`. */
	prefix: string;
	signal?: AbortSignal;
}

/** Something in the Sandbox that destroying it would lose; `detached` is a commit no branch reaches. */
export type Unsaved = "uncommitted" | "detached" | "stash" | "submodule";

export interface SyncResult {
	/** Whether the Sandbox's commits are on the host; a failed fetch of `origin` loses none and does not count. */
	ok: boolean;
	/** The branches that moved and are now on the host. */
	moved: { branch: string; commit: string }[];
	/** Whether /workspace has uncommitted changes; absent when the Sandbox could not be asked. */
	uncommitted?: boolean;
	/** Over /workspace and every worktree; absent when unknown, which is not the same as nothing. */
	unsaved?: Unsaved[];
}

/**
 * In the Sandbox's repository: the bundle being transferred, and the remote-tracking refs the host last fetched
 * `origin` for; `.new` has those of the current report, which replace them once it is fetched.
 */
const BUNDLE = ".git/pi-sbx-sync.bundle";
const REMOTES = ".git/pi-sbx-remotes";
const remotesNow = "git for-each-ref --format='%(objectname) %(refname)' refs/remotes";

// Lists the branches that moved since their sync baseline (`refs/pi-sbx/synced/<branch>`, set by the checkout copy)
// and bundles those with commits the host lacks. A change in remote-tracking refs means the turn pushed; `uncommitted`
// feeds the ownership registry (ADR-0010). A git command that fails counts as something left, and the `left` lines
// are complete only with `checked`.
const REPORT = `
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
rm -f ${BUNDLE}
status="status --porcelain --untracked-files=normal --ignore-submodules=none"
# A submodule's commits and stashes exist only in its git directory: one no remote-tracking ref reaches would be lost.
pushedall() { local found; found=$(git "$@" rev-list -n1 --all --reflog HEAD --not --remotes) && [ -z "$found" ]; }
# The gitlinks of the repository at $1, nested ones included: their trees and commits.
gitlinks() (
	set -o pipefail
	git -C "$1" ls-files -z --stage | while IFS= read -r -d '' entry; do
		[[ $entry == "160000 "* ]] || continue
		sub="$1/\${entry#*$'\t'}"
		if [ -e "$sub/.git" ]; then
			changes=$(git --no-optional-locks -C "$sub" $status) && [ -z "$changes" ] && pushedall -C "$sub" || echo "left submodule"
			gitlinks "$sub"
		elif [ -n "$(ls -A "$sub" 2>/dev/null)" ]; then
			echo "left submodule"
		fi
	done || echo "left submodule"
)
changes=$(git $status) && [ -z "$changes" ] || { echo uncommitted; echo "left uncommitted"; }
! git rev-parse -q --verify refs/stash >/dev/null || echo "left stash"
# Other worktrees, ignored directories included, and the HEAD even of one whose directory is gone; without optional
# locks, as agents may be working in them.
trees=$(git worktree list --porcelain) || echo "left uncommitted"
while read -r key value; do
	case $key in
		worktree)
			[ ! -d "$value" ] || gitlinks "$value"
			[ ! -d "$value" ] || [ "$value" -ef . ] || { changes=$(git --no-optional-locks -C "$value" $status) && [ -z "$changes" ]; } || echo "left uncommitted" ;;
		HEAD)
			# All zeros: a branch with no commit yet.
			[ -z "\${value//0/}" ] || [ -n "$(git for-each-ref --count=1 --contains "$value" refs/heads)" ] || echo "left detached" ;;
	esac
done <<<"$trees"
# Git directories of submodules no longer checked out (deinitialized, removed) still hold what was done in them.
common=$(git rev-parse --git-common-dir) || echo "left submodule"
for modules in "$common/modules" "$common"/worktrees/*/modules; do
	[ -d "$modules" ] || continue
	(
		set -o pipefail
		find "$modules" -type d -name objects -prune | while read -r objects; do
			[ ! -f "\${objects%/objects}/HEAD" ] || pushedall --git-dir="\${objects%/objects}" --work-tree=. || echo "left submodule"
		done
	) || echo "left submodule"
done
echo checked
${remotesNow} > ${REMOTES}.new
[ "$(cat ${REMOTES}.new)" = "$(cat ${REMOTES} 2>/dev/null)" ] || echo pushed
new=()
while read -r sha branch; do
	[ "$sha" = "$(git rev-parse -q --verify "refs/pi-sbx/synced/$branch")" ] && continue
	echo "branch $sha $branch"
	[ -n "$(git rev-list -n1 "$sha" --not --glob='refs/pi-sbx/synced/*')" ] && new+=("refs/heads/$branch")
done < <(git for-each-ref --format='%(objectname) %(refname:strip=2)' refs/heads)
if [ \${#new[@]} -gt 0 ]; then git bundle create -q ${BUNDLE} "\${new[@]}" --not --glob='refs/pi-sbx/synced/*' && echo bundle; fi
`;

// The last fetch of `origin` asked for, by repository; on `globalThis`, so every instance of the extension in this process shares them.
const fetches = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:origin-fetches")] ??= new Map()) as Map<string, Promise<unknown>>;

/**
 * Fetches `origin` on the host, one at a time per repository (its worktrees share the refs): git refuses one of two
 * fetches that bring the same ref. The time limit includes the wait for the others, as the end of a turn waits for it.
 */
async function fetchOrigin(host: string, signal: AbortSignal | undefined): Promise<void> {
	const repository = resolve(host, (await git(host, signal, "rev-parse", "--git-common-dir")).trim());
	const given = new AbortController();
	const stop = signal ? AbortSignal.any([signal, given.signal]) : given.signal;
	const previous = fetches.get(repository) ?? Promise.resolve();
	const fetch = previous.then(() => git(host, stop, "fetch", "-q", "origin"));
	const settled = fetch.then(() => {}, () => {}).finally(() => {
		if (fetches.get(repository) === settled) fetches.delete(repository);
	});
	fetches.set(repository, settled);
	await within(FETCH_TIMEOUT_MS, fetch, signal).finally(() => given.abort());
}

/** Brings the Sandbox's new commits to the host's repository; failures are warnings, never thrown. */
export async function syncCommits(sandbox: SandboxConnection, ctx: ExtensionContext, { repo, prefix, signal }: SyncRequest): Promise<SyncResult> {
	const log = setupLog(ctx);
	const result: SyncResult = { ok: false, moved: [] };
	const host = await git(repo, signal, "rev-parse", "--show-toplevel").then((out) => out.trim(), () => undefined);
	if (!host) return result;
	const temp = mkdtempSync(join(tmpdir(), "pi-sbx-sync-"));
	// Every step in the Sandbox ends with the signal, also one that never answers.
	const inSandbox = <T>(operation: Parameters<typeof sandbox.run<T>>[1]) =>
		unlessAborted(signal, () => sandbox.run(ctx, operation, signal));
	const script = (text: string) => inSandbox((adapter, id) => exec(adapter, id, text, signal));
	try {
		const report = (await script(REPORT)).split("\n");
		result.uncommitted = report.includes("uncommitted");
		if (report.includes("checked")) {
			result.unsaved = (["uncommitted", "detached", "stash", "submodule"] as const).filter((left) => report.includes(`left ${left}`));
		}
		sandbox.recordTurn(ctx, result.uncommitted);
		const moved = await movedBranches(report);
		const pushed = report.includes("pushed");
		const refs = `refs/sbx/${prefix}/`;

		if (report.includes("bundle")) {
			const tar = await inSandbox((adapter, id) => adapter.receive(id, `${WORKSPACE}/${BUNDLE}`));
			const bundle = await extractBundle(tar, temp, signal);
			await git(host, signal, "fetch", "-q", "--no-write-fetch-head", bundle, `+refs/heads/*:${refs}*`);
		}
		if (moved.length > 0) {
			// Branches that only moved to commits the host already has are not in the bundle.
			const updates = moved.map(([sha, branch]) => `update ${refs}${branch} ${sha}\n`).join("");
			await run("sh", ["-c", `printf %s "$1" | git ${NO_HOOKS.join(" ")} update-ref --stdin`, "sh", updates], { cwd: host, signal });
			result.moved = moved.map(([commit, branch]) => ({ branch, commit }));
			const synced = moved.map(([sha, branch]) => `update refs/pi-sbx/synced/${branch} ${sha}\n`).join("");
			await script(`printf %s ${quote(synced)} | git update-ref --stdin`);
			log(`pi-sbx · sync: ${moved.map(([, branch]) => `sbx/${prefix}/${branch}`).join(", ")}`);
		}
		await script(`rm -f ${BUNDLE}`);
		result.ok = true;
		if (pushed) {
			try {
				await fetchOrigin(host, signal);
				await script(`mv ${REMOTES}.new ${REMOTES}`);
				log("pi-sbx · sync: fetched origin");
			} catch (error) {
				log(`pi-sbx · sync: could not fetch origin, retrying next turn: ${errorMessage(error)}`, "warning");
			}
		}
	} catch (error) {
		log(`pi-sbx · sync: failed, retrying next turn: ${errorMessage(error)}`, "warning");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	return result;
}

// The Sandbox is untrusted: what comes out of it is checked before the host acts on it.

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The report's `branch <sha> <branch>` lines; a malformed one (bad SHA, invalid branch name) fails the sync. */
async function movedBranches(report: string[]): Promise<[sha: string, branch: string][]> {
	const moved: [string, string][] = [];
	for (const line of report.filter((l) => l.startsWith("branch "))) {
		const [, sha, branch, ...rest] = line.split(" ");
		const valid =
			rest.length === 0 &&
			SHA.test(sha ?? "") &&
			branch !== undefined &&
			(await run("git", ["check-ref-format", `refs/heads/${branch}`]).then(() => true, () => false));
		if (!valid) throw new Error(`malformed branch line from the Sandbox: ${JSON.stringify(line)}`);
		moved.push([sha!, branch!]);
	}
	return moved;
}

/** Extracts the bundle from the Sandbox's tar into `dir`, refusing an archive with anything but that one file. */
async function extractBundle(tar: NodeJS.ReadableStream, dir: string, signal?: AbortSignal): Promise<string> {
	const archive = join(dir, "sync.tar");
	await pipeline(tar, createWriteStream(archive), { signal });
	const name = basename(BUNDLE);
	const entries = (await run("tar", ["-tf", archive])).stdout.split("\n").filter(Boolean);
	const out = join(dir, "out");
	mkdirSync(out);
	if (entries.length === 1 && entries[0] === name) await run("tar", ["-xf", archive, "-C", out, "--no-same-owner", name]);
	const bundle = join(out, name);
	if (entries.length !== 1 || entries[0] !== name || !lstatSync(bundle).isFile() || readdirSync(out).length !== 1) {
		throw new Error(`unexpected bundle archive from the Sandbox: ${JSON.stringify(entries)}`);
	}
	return bundle;
}

/** Runs a script in /workspace; returns its output, throwing on a non-zero exit. */
async function exec(adapter: SandboxAdapter, id: string, script: string, signal?: AbortSignal): Promise<string> {
	let output = "";
	const { exitCode } = await adapter.exec(id, script, { cwd: WORKSPACE, env: {}, signal, onData: (d) => (output += d) });
	if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${output.trim()}`);
	return output;
}
