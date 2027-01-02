// The ownership registry (ADR-0010): one file per Sandbox under `<config dir>/sandboxes/`, written by the root
// session that holds it, read by `pi-sbx prune` to tell a Sandbox in use, Resumable or Orphaned.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config.ts";

export interface RegistrySession {
	id: string;
	/** Absent for a session without a file (in memory). */
	file?: string;
}

export interface RegistryEntry {
	adapter: string;
	sandboxId: string;
	repository: string;
	/** Every session that attached the Sandbox, on create or reattach. */
	sessions: RegistrySession[];
	/** ISO time. */
	lastUse: string;
	/** `git status --porcelain` in the Sandbox was not empty after the last turn; absent until a turn recorded it. */
	uncommitted?: boolean;
	/** The `pi` holding the Sandbox (Idle stop included); absent once it shut down. */
	pid?: number;
	/** Set for a Sandboxed subagent's Sandbox (ADR-0016), which no session record names. */
	agent?: RegistryAgent;
}

export interface RegistryAgent {
	/** The agent that opened the Sandbox, then the ones that continued it. */
	ids: string[];
	description: string;
	branch: string;
	/** Where the branch started. */
	commit: string;
	profile?: string;
	/** From the Contract check at creation, so `continue` needs no new check. */
	optionalClis?: string[];
	/** The first opening has not finished. */
	opening?: boolean;
	/** It was to be destroyed and could not be. */
	discard?: boolean;
}

const dir = () => join(configDir(), "sandboxes");
const file = (adapter: string, sandboxId: string) => join(dir(), `${encodeURIComponent(`${adapter}:${sandboxId}`)}.json`);

export function readEntry(adapter: string, sandboxId: string): RegistryEntry | undefined {
	try {
		return JSON.parse(readFileSync(file(adapter, sandboxId), "utf8"));
	} catch {
		return undefined;
	}
}

export function readEntries(): RegistryEntry[] {
	let names: string[];
	try {
		names = readdirSync(dir()).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		try {
			return [JSON.parse(readFileSync(join(dir(), name), "utf8")) as RegistryEntry];
		} catch {
			return [];
		}
	});
}

/**
 * Applies `change` to the Sandbox's entry and writes it atomically; without one, a new entry when `create`, else
 * nothing. shortcut: no lock across processes, so two `pi` updating one Sandbox at once may lose a session; add one
 * if that happens in practice.
 */
export function updateEntry(
	adapter: string,
	sandboxId: string,
	repository: string,
	change: (entry: RegistryEntry) => void,
	create = true,
): void {
	const existing = readEntry(adapter, sandboxId);
	if (!existing && !create) return;
	const entry = existing ?? { adapter, sandboxId, repository, sessions: [], lastUse: "" };
	change(entry);
	entry.lastUse = new Date().toISOString();
	mkdirSync(dir(), { recursive: true });
	const target = file(adapter, sandboxId);
	writeFileSync(`${target}.${process.pid}.tmp`, `${JSON.stringify(entry, null, "\t")}\n`);
	renameSync(`${target}.${process.pid}.tmp`, target);
}

export function deleteEntry(adapter: string, sandboxId: string): void {
	rmSync(file(adapter, sandboxId), { force: true });
}

/** Whether process `pid` exists (EPERM: it does, owned by another user). */
export function pidAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
