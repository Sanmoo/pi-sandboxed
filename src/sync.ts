// Code leaving the Sandbox: after every turn, the Sandbox's new commits are fetched into the user's repository under
// `refs/sbx/<session>/<branch>` (which `git log sbx/<session>/<branch>` resolves), never a branch, so the user's
// checkout and branches are never touched. Only the root session syncs; children share its Sandbox.
import { execFile } from "node:child_process";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SandboxConnection, WORKSPACE } from "./sandbox.ts";

const run = promisify(execFile);
// A credential prompt would hang the turn: `git fetch origin` uses only what needs no terminal.
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
const git = async (cwd: string, ...args: string[]) =>
	(await run("git", args, { cwd, env: gitEnv, maxBuffer: 64 * 1024 * 1024 })).stdout;

/** In the Sandbox's repository: the bundle being transferred, and the remote-tracking refs seen at the last sync. */
const BUNDLE = ".git/pi-sbx-sync.bundle";
const REMOTES = ".git/pi-sbx-remotes";
const remotesNow = "git for-each-ref --format='%(objectname) %(refname)' refs/remotes";

// Lists the branches that moved since their sync baseline (`refs/pi-sbx/synced/<branch>`, set by the checkout copy)
// and bundles those with commits the host lacks. A change in remote-tracking refs means the turn pushed.
const REPORT = `
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
rm -f ${BUNDLE}
[ "$(${remotesNow})" = "$(cat ${REMOTES} 2>/dev/null)" ] || echo pushed
new=()
while read -r sha branch; do
	[ "$sha" = "$(git rev-parse -q --verify "refs/pi-sbx/synced/$branch")" ] && continue
	echo "branch $sha $branch"
	[ -n "$(git rev-list -n1 "$sha" --not --glob='refs/pi-sbx/synced/*')" ] && new+=("refs/heads/$branch")
done < <(git for-each-ref --format='%(objectname) %(refname:strip=2)' refs/heads)
if [ \${#new[@]} -gt 0 ]; then git bundle create -q ${BUNDLE} "\${new[@]}" --not --glob='refs/pi-sbx/synced/*' && echo bundle; fi
`;

/** Brings the turn's new commits to the host's repository; failures are warnings, never thrown. */
export async function syncCommits(sandbox: SandboxConnection, ctx: ExtensionContext): Promise<void> {
	const log = (line: string, type: "info" | "warning" = "info") =>
		ctx.hasUI ? ctx.ui.notify(line, type) : process.stderr.write(`${line}\n`);
	const host = await git(ctx.cwd, "rev-parse", "--show-toplevel").then((out) => out.trim(), () => undefined);
	if (!host) return;
	const temp = mkdtempSync(join(tmpdir(), "pi-sbx-sync-"));
	try {
		const report = (await exec(sandbox, ctx, REPORT)).split("\n");
		const moved = report.filter((line) => line.startsWith("branch ")).map((line) => line.split(" ").slice(1) as [string, string]);
		const pushed = report.includes("pushed");
		const prefix = `refs/sbx/${ctx.sessionManager.getSessionId()}/`;

		if (report.includes("bundle")) {
			const tar = await sandbox.run(ctx, (adapter, id) => adapter.receive(id, `${WORKSPACE}/${BUNDLE}`));
			await pipeline(tar, createWriteStream(join(temp, "sync.tar")));
			await run("tar", ["-xf", join(temp, "sync.tar"), "-C", temp]);
			const bundle = join(temp, basename(BUNDLE));
			await git(host, "fetch", "-q", "--no-write-fetch-head", bundle, `+refs/heads/*:${prefix}*`);
		}
		if (moved.length > 0) {
			// Branches that only moved to commits the host already has are not in the bundle.
			const updates = moved.map(([sha, branch]) => `update ${prefix}${branch} ${sha}\n`).join("");
			await run("sh", ["-c", `printf %s "$1" | git update-ref --stdin`, "sh", updates], { cwd: host });
			const synced = moved.map(([sha, branch]) => `update refs/pi-sbx/synced/${branch} ${sha}\n`).join("");
			await exec(sandbox, ctx, `printf %s ${quote(synced)} | git update-ref --stdin`);
			log(`pi-sbx · sync: ${moved.map(([, branch]) => `sbx/${ctx.sessionManager.getSessionId()}/${branch}`).join(", ")}`);
		}
		await exec(sandbox, ctx, `rm -f ${BUNDLE}; ${remotesNow} > ${REMOTES}`);
		if (pushed) {
			await git(host, "fetch", "-q", "origin");
			log("pi-sbx · sync: fetched origin");
		}
	} catch (error) {
		log(`pi-sbx · sync: failed, retrying next turn: ${error instanceof Error ? error.message : String(error)}`, "warning");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Runs a script in /workspace; returns its output, throwing on a non-zero exit. */
async function exec(sandbox: SandboxConnection, ctx: ExtensionContext, script: string): Promise<string> {
	let output = "";
	const { exitCode } = await sandbox.run(ctx, (adapter, id) =>
		adapter.exec(id, script, { cwd: WORKSPACE, env: {}, onData: (d) => (output += d) }),
	);
	if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${output.trim()}`);
	return output;
}
