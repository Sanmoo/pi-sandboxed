// `pi-sbx prune`: removes Orphaned Sandboxes (with `--all`, Resumable and unknown-owner ones too, or exactly the
// ids given), never one in use. Which is which comes from the ownership registry (ADR-0010). Without ids it also deletes
// the Unused images of the adapters that have them (#87), unless `--no-images`.
import { formatCost, type SandboxAdapter, type SandboxInfo, type UnusedImage } from "./adapter.ts";
import { sandboxRecordInFile } from "./lifecycle.ts";
import { deleteEntry, pidAlive, readEntries, readEntry, type RegistryEntry } from "./registry.ts";

export type SandboxClass = "in use" | "Orphaned" | "Resumable" | "unknown owner";

export interface Classification {
	class: SandboxClass;
	/** Who holds a Sandbox in use. */
	holder?: string;
}

/** The class of Sandbox `info` of adapter `adapter`, from its registry entry (undefined: none). */
export function classify(adapter: string, info: SandboxInfo, entry: RegistryEntry | undefined): Classification {
	if (entry && pidAlive(entry.pid)) {
		const who = entry.agent ? `agent "${entry.agent.description}"` : `session ${entry.sessions.at(-1)?.id ?? "?"}`;
		return { class: "in use", holder: `${who} (pi PID ${entry.pid})` };
	}
	// A Sandboxed subagent's Sandbox is kept for another one, even one a crash left running.
	if (entry?.agent) return { class: entry.agent.opening || entry.agent.discard ? "Orphaned" : "Resumable" };
	if (info.state === "running") return { class: "in use", holder: "running" };
	if (!entry) return { class: "unknown owner" };
	const reattached = entry.sessions.some((s) => {
		let record;
		try {
			record = s.file ? sandboxRecordInFile(s.file, s.id) : undefined;
		} catch {
			// A session file that cannot be read might still reattach it: keep the Sandbox.
			return true;
		}
		return record?.adapter === adapter && record.sandboxId === info.id;
	});
	return { class: reattached ? "Resumable" : "Orphaned" };
}

export interface PruneOptions {
	/** Also Resumable and unknown-owner Sandboxes. */
	all?: boolean;
	/** Exactly these Sandboxes. */
	ids?: string[];
	/** Leave every Unused image alone (`--no-images`). */
	noImages?: boolean;
	/** The adapters were named (`--adapter`): one that cannot list is an error and nothing is removed, not skipped. */
	named?: boolean;
	/** Destroy without asking. */
	yes?: boolean;
	/** Asks a yes/no question; undefined without a terminal. */
	confirm?: (question: string) => Promise<boolean>;
}

export interface Candidate extends Classification {
	adapter: string;
	id: string;
	entry?: RegistryEntry;
	cost?: number;
}

interface ImageCandidate extends UnusedImage {
	adapter: string;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Lists, confirms and destroys; resolves to the exit code. An adapter that cannot list is skipped. */
export async function prune(adapters: Record<string, SandboxAdapter>, options: PruneOptions, log: (line: string) => void): Promise<number> {
	const listed = new Map<string, SandboxInfo[]>();
	const listedAt = new Date().toISOString();
	for (const [name, adapter] of Object.entries(adapters)) {
		try {
			listed.set(name, await adapter.list());
		} catch (error) {
			if (!options.named) log(`${name}: skipped (${message(error)})`);
			else {
				log(`${name}: cannot list (${message(error)}), nothing removed`);
				return 1;
			}
		}
	}
	const entries = readEntries();
	const all: Candidate[] = [...listed].flatMap(([adapter, infos]) =>
		infos.map((info) => {
			const entry = entries.find((e) => e.adapter === adapter && e.sandboxId === info.id);
			return { adapter, id: info.id, entry, ...classify(adapter, info, entry) };
		}),
	);
	try {
		let candidates: Candidate[];
		if (options.ids?.length) {
			const errors = options.ids.flatMap((id) => {
				const found = all.filter((s) => s.id === id);
				if (found.length === 0) return [`${id}: no such Sandbox on the adapters listed`];
				return found.filter((s) => s.class === "in use").map((s) => `${id}: in use by ${s.holder}, not removed`);
			});
			if (errors.length) {
				for (const error of errors) log(error);
				return 1;
			}
			candidates = all.filter((s) => options.ids!.includes(s.id));
		} else {
			const wanted: SandboxClass[] = options.all ? ["Orphaned", "Resumable", "unknown owner"] : ["Orphaned"];
			candidates = all.filter((s) => wanted.includes(s.class));
		}
		const images: ImageCandidate[] = [];
		let failures = 0;
		for (const [name, adapter] of Object.entries(adapters)) {
			if (options.ids?.length || options.noImages || !listed.has(name) || !adapter.unusedImages || !adapter.deleteImage) continue;
			// An image freed by a Sandbox this run removes counts as unused already.
			const removing = candidates.filter((c) => c.adapter === name).map((c) => c.id);
			try {
				images.push(...(await adapter.unusedImages(removing)).map((i) => ({ adapter: name, ...i })));
			} catch (error) {
				log(`${name}: Unused images skipped (${message(error)})`);
				failures++;
			}
		}
		if (candidates.length === 0 && images.length === 0) {
			log("Nothing to remove.");
			return failures ? 1 : 0;
		}
		await Promise.all(
			candidates.map(async (c) => {
				try {
					c.cost = await adapters[c.adapter].costEstimate?.(c.id);
				} catch {
					// A failing lookup only leaves the figure out.
				}
			}),
		);
		showList(candidates, log);
		showImages(images, log);
		if (!options.yes) {
			if (!options.confirm) {
				log("No terminal to confirm: nothing removed. Run again with --yes to remove them.");
				return 1;
			}
			const these = (n: number, one: string, many: string) => (n === 0 ? [] : [n === 1 ? `this ${one}` : `these ${n} ${many}`]);
			const what = [...these(candidates.length, "Sandbox", "Sandboxes"), ...these(images.length, "Unused image", "Unused images")].join(" and ");
			if (!(await options.confirm(`Remove ${what}? [y/N] `))) {
				log("Nothing removed.");
				return 0;
			}
		}
		for (const c of candidates) failures += await destroy(adapters[c.adapter], c, log);
		for (const i of images) failures += await deleteImage(adapters[i.adapter], i, log);
		return failures ? 1 : 0;
	} finally {
		// Entries of Sandboxes their adapter no longer lists, even when nothing was removed. Read again: one held or
		// written since the listing may be a Sandbox the listing missed (a new one, an eventually consistent search).
		for (const { adapter, sandboxId } of entries) {
			const infos = listed.get(adapter);
			const e = readEntry(adapter, sandboxId);
			if (infos && e && !infos.some((s) => s.id === sandboxId) && !pidAlive(e.pid) && e.lastUse < listedAt) deleteEntry(adapter, sandboxId);
		}
	}
}

/** Destroys `c` unless it is now in use (registry and state read again); resolves to its failure count. */
async function destroy(adapter: SandboxAdapter, c: Candidate, log: (line: string) => void): Promise<number> {
	const name = `${c.adapter}: ${c.id}`;
	try {
		const info = (await adapter.list()).find((s) => s.id === c.id);
		if (!info) {
			deleteEntry(c.adapter, c.id);
			log(`${name}: already gone`);
			return 0;
		}
		const now = classify(c.adapter, info, readEntry(c.adapter, c.id));
		if (now.class === "in use") {
			log(`${name}: skipped, now in use by ${now.holder}`);
			return 0;
		}
		// shortcut: a session reattaching right now registers only once reattached, so it can lose the Sandbox in this
		// window (and then creates a new one); add a lock to the registry if that happens in practice.
		await adapter.destroy(c.id);
		deleteEntry(c.adapter, c.id);
		log(`${name}: removed`);
		return 0;
	} catch (error) {
		log(`${name}: failed to remove: ${message(error)}`);
		return 1;
	}
}

/** Deletes `i` unless it is now in use (the adapter checks again); resolves to its failure count. */
async function deleteImage(adapter: SandboxAdapter, i: ImageCandidate, log: (line: string) => void): Promise<number> {
	const name = `${i.adapter}: ${i.name}`;
	try {
		const result = await adapter.deleteImage!(i.ref);
		log(`${name}: ${{ deleted: "deleted", "in use": "skipped, in use", gone: "already gone" }[result]}`);
		return 0;
	} catch (error) {
		log(`${name}: failed to delete: ${message(error)}`);
		return 1;
	}
}

function showImages(images: ImageCandidate[], log: (line: string) => void) {
	if (images.length === 0) return;
	log("Unused images");
	for (const i of images) {
		const parts = [`${i.adapter} ${i.name}`, i.builtAt && `built ${i.builtAt.toLocaleString()}`, i.bytes !== undefined && `${(i.bytes / 2 ** 30).toFixed(2)} GiB`];
		log(`  ${parts.filter(Boolean).join(" · ")}`);
	}
}

function showList(candidates: Candidate[], log: (line: string) => void) {
	const repositories = [...new Set(candidates.map((c) => c.entry?.repository))];
	for (const repository of repositories) {
		log(repository ?? "(repository unknown)");
		for (const c of candidates.filter((c) => c.entry?.repository === repository)) log(`  ${describe(c)}`);
	}
}

/** One Sandbox's line, `state` and `worktree` (the place it was opened) only when given; shared with `pi-sbx list`. */
export function describe(c: Candidate & { state?: string; worktree?: string }): string {
	const e = c.entry;
	const parts = [
		`${c.adapter} ${c.id}`,
		c.state,
		c.class,
		c.worktree && `worktree ${c.worktree}`,
		e?.agent && `agent "${e.agent.description}" · branch ${e.agent.branch}`,
		e?.sessions.length ? `session ${e.sessions.map((s) => s.id).join(", ")}` : undefined,
		e ? `last use ${new Date(e.lastUse).toLocaleString()}` : undefined,
		c.cost === undefined ? undefined : formatCost(c.cost),
		e?.uncommitted ? "uncommitted changes at the last turn" : undefined,
	];
	return parts.filter(Boolean).join(" · ");
}
