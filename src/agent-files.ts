// The files outside git of a Sandboxed subagent (ADR-0016): the launch's `files` go in, to the same absolute paths, and
// what the agent leaves in `/outbox` comes out to a host folder only that Sandbox writes to, with no approval.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cacheDir, createFilesDir } from "./anchor.ts";
import { escapeChar, escapeHidden } from "./approval.ts";
import type { SandboxAccess } from "./sandbox.ts";
import { unlessAborted } from "./sync.ts";
import { remote } from "./tools/remote.ts";
import { download, hostPath } from "./transfer.ts";

const run = promisify(execFile);

export const OUTBOX = "/outbox";

/** The host paths of the launch's `files`; throws, naming it, on one that is not there. */
export async function resolveFiles(ctx: ExtensionContext, files: string[]): Promise<string[]> {
	const paths = new Set<string>();
	for (const file of files) {
		const path = hostPath(ctx, file);
		await stat(path).catch((error) => {
			const why = error.code === "ENOENT" ? "does not exist" : `cannot be read (${error.code})`;
			throw new Error(`"files": ${file} ${why} (${path})`);
		});
		paths.add(path);
	}
	return [...paths];
}

/**
 * Copies `paths` as they are now, links followed, into the one archive the opening sends to the Sandbox's `/`, along
 * with an empty `/outbox`. Returns the copy's own directory, to be removed by the caller.
 */
export async function packFiles(paths: string[]): Promise<{ dir: string; archive: string }> {
	const dir = createFilesDir();
	const archive = join(dir, "pack.tar");
	try {
		mkdirSync(join(dir, "outbox"));
		// `tar` refuses a trailing `-C`.
		const given = paths.length ? ["-C", "/", "--", ...paths.map((path) => relative("/", path))] : [];
		await run("tar", ["-c", "-h", "-f", archive, "-C", dir, "outbox", ...given]);
		return { dir, archive };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw new Error(`"files" could not be copied: ${(error as { stderr?: string }).stderr?.trim() || String(error)}`);
	}
}

export const outboxDir = (id: string) => join(cacheDir(), "outbox", id);

/** Prints a hash of what `/outbox` holds, or `empty`; fails when that cannot be told. Only Contract tools. */
const STATE = `set -o pipefail
if [ ! -e outbox ] && [ ! -L outbox ]; then echo "pi-sbx-outbox empty"; exit; fi
[ -d outbox ] && [ ! -L outbox ] || { echo "/outbox is not a directory"; exit 1; }
cd outbox || exit
top=$(find . ! -name . -prune) || exit
if [ -z "$top" ]; then echo "pi-sbx-outbox empty"; exit; fi
state=$({ find . -type d -print0 && echo && find . -type f -print0 && echo && find . -type f -perm -100 -print0 && echo &&
	find . -type f -exec git hash-object --no-filters -- {} +; } | git hash-object --stdin) || exit
echo "pi-sbx-outbox $state"`;

/**
 * Makes the host's folder of agent `id` match the Sandbox's `/outbox`, transferring nothing when it is still in the
 * state `brought` by an earlier call. Returns the state now on the host; a throw means the host may lack something.
 */
export function syncOutbox(
	sandbox: SandboxAccess,
	ctx: ExtensionContext,
	id: string,
	brought: string | undefined,
	signal: AbortSignal,
): Promise<string> {
	return unlessAborted(signal, async () => {
		const { exitCode, output } = await remote(sandbox, ctx, signal).run(STATE);
		const state = /^pi-sbx-outbox (empty|[0-9a-f]{40,64})$/m.exec(output.toString())?.[1];
		if (exitCode !== 0 || !state) throw new Error(`could not read ${OUTBOX}: ${output.toString().trim()}`);
		if (state === brought) return state;
		const target = outboxDir(id);
		if (state !== "empty") {
			const dropped = await download(sandbox, ctx, OUTBOX, target, signal, true);
			if (dropped.length) {
				ctx.ui.notify(`pi-sbx · outbox: skipped ${dropped.length} link(s) or special file(s): ${dropped.map(printable).join(", ")}`, "warning");
			}
		} else if (existsSync(target)) {
			rmSync(target, { recursive: true, force: true });
			mkdirSync(target);
		}
		return state;
	});
}

/** The Sandbox chose these names: none may break out of its line. */
export const printable = (name: string) => escapeHidden(name.replace(/[\x00-\x1f]/g, escapeChar));

/** How many of the Outbox's files a result names. */
const LISTED = 200;

/** What an agent's result says about its Outbox: the folder and the files; nothing when there are none. */
export function outboxReport(id: string): string | undefined {
	const dir = outboxDir(id);
	if (!existsSync(dir)) return undefined;
	const files = readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
	if (!files.length) return undefined;
	const more = files.length > LISTED ? `\n… and ${files.length - LISTED} more` : "";
	return `Files from its Outbox, in ${dir}:\n${files.slice(0, LISTED).map(printable).join("\n")}${more}`;
}
