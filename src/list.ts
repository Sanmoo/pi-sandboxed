// `pi-sbx list`: the Sandboxes every adapter still has, running or stopped, of the current repository (with `--all`,
// of every repository and of unknown owner), classified like `pi-sbx prune` does from the ownership registry (ADR-0010).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { SandboxAdapter } from "./adapter.ts";
import { type Candidate, classify, describe } from "./prune.ts";
import { readEntries } from "./registry.ts";

/**
 * The main checkout of the repository holding `path`, so its linked worktrees count as the same repository. A path
 * gone (a removed worktree) is resolved from its nearest existing ancestor; outside git, `path` itself.
 */
export function mainCheckout(path: string): string {
	let dir = path;
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	try {
		const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return basename(common) === ".git" ? dirname(common) : common;
	} catch {
		return path;
	}
}

interface Listed extends Candidate {
	state: string;
	repository?: string;
	worktree?: string;
}

/** Prints the Sandboxes of the repository at `cwd` (every one with `all`); resolves to the exit code. */
export async function list(adapters: Record<string, SandboxAdapter>, options: { all?: boolean; cwd: string }, log: (line: string) => void): Promise<number> {
	const entries = readEntries();
	const mains = new Map<string, string>();
	const main = (path: string) => mains.get(path) ?? mains.set(path, mainCheckout(path)).get(path)!;
	const found: Listed[] = [];
	for (const [adapter, a] of Object.entries(adapters)) {
		let infos;
		try {
			infos = await a.list();
		} catch (error) {
			log(`${adapter}: skipped (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		for (const info of infos) {
			const entry = entries.find((e) => e.adapter === adapter && e.sandboxId === info.id);
			const repository = entry && main(entry.repository);
			const worktree = entry && entry.repository !== repository ? entry.repository : undefined;
			found.push({ adapter, id: info.id, state: info.state, entry, repository, worktree, ...classify(adapter, info, entry) });
		}
	}
	const here = main(options.cwd);
	const shown = options.all ? found : found.filter((s) => s.repository === here);
	await Promise.all(
		shown.map(async (s) => {
			try {
				s.cost = await adapters[s.adapter].costEstimate?.(s.id);
			} catch {
				// A failing lookup only leaves the figure out.
			}
		}),
	);
	if (shown.length === 0) log(options.all ? "No Sandboxes." : `No Sandboxes for ${here}.`);
	for (const repository of new Set(shown.map((s) => s.repository))) {
		log(repository ?? "(repository unknown)");
		for (const s of shown.filter((s) => s.repository === repository)) log(`  ${describe(s)}`);
	}
	const unknown = options.all ? 0 : found.filter((s) => !s.entry).length;
	if (unknown) log(`${unknown} Sandbox${unknown === 1 ? "" : "es"} of unknown owner not shown: pi-sbx list --all shows them.`);
	return 0;
}
