// The Sandbox across runs: its record in the session, reattaching it on resume, and pruning stopped ones.
import { readFileSync } from "node:fs";
import type { SandboxAdapter } from "./adapter.ts";
import { type SetupLog, step } from "./setup.ts";

/** Custom session entry naming the root session's Sandbox. */
export const RECORD_TYPE = "pi-sbx-sandbox";

export interface SandboxRecord {
	adapter: string;
	/** The Sandbox profile; absent for the implicit one, an ad hoc `--adapter` and records older than profiles. */
	profile?: string;
	sandboxId: string;
	/** From the Contract check at creation, so a reattach needs no new check. */
	optionalClis?: string[];
}

interface Entry {
	type: string;
	customType?: string;
	data?: unknown;
}

/** The latest Sandbox record among a session's entries. */
export function sandboxRecord(entries: readonly Entry[]): SandboxRecord | undefined {
	return entries.findLast((e) => e.type === "custom" && e.customType === RECORD_TYPE)?.data as SandboxRecord | undefined;
}

/** The Sandbox record in session file `file`, if it exists and is the session `sessionId`. */
export function sandboxRecordInFile(file: string, sessionId: string): SandboxRecord | undefined {
	let lines: string[];
	try {
		lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
	} catch {
		return undefined;
	}
	const entries = lines.map((line) => JSON.parse(line) as Entry & { id?: string });
	if (entries[0]?.type !== "session" || entries[0].id !== sessionId) return undefined;
	return sandboxRecord(entries);
}

/** Restarts the recorded Sandbox if the adapter still has it; false when it is gone. Nothing is copied. */
export async function reattach(adapter: SandboxAdapter, id: string, log: SetupLog): Promise<boolean> {
	const started = performance.now();
	const found = await step(
		log,
		"sandbox",
		async () => {
			const sandbox = (await adapter.list()).find((s) => s.id === id);
			if (sandbox?.state === "stopped") await adapter.resume(id);
			return sandbox !== undefined;
		},
		(found) => (found ? `reattached ${id}` : `${id} no longer exists; creating a new one`),
	);
	if (found) log(`pi-sbx · ready in ${((performance.now() - started) / 1000).toFixed(1)}s`);
	return found;
}

/** Told to the agent when its Sandbox had to be replaced. */
export function lostStateNotice(record: SandboxRecord, why: string): string {
	return (
		`The previous Sandbox of this session (${record.sandboxId}, adapter ${record.adapter}) ${why}, ` +
		"so its state was lost: a new Sandbox was created from the current checkout. " +
		"Anything installed or changed only inside the old Sandbox must be redone."
	);
}

/** Destroys the stopped Sandboxes of every adapter; an adapter that cannot list is skipped. Returns the failures. */
export async function prune(adapters: Record<string, SandboxAdapter>, log: (line: string) => void): Promise<number> {
	let failures = 0;
	for (const [name, adapter] of Object.entries(adapters)) {
		let sandboxes;
		try {
			sandboxes = await adapter.list();
		} catch (error) {
			log(`${name}: skipped (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		for (const { id } of sandboxes.filter((s) => s.state === "stopped")) {
			try {
				await adapter.destroy(id);
				log(`${name}: removed ${id}`);
			} catch (error) {
				failures++;
				log(`${name}: failed to remove ${id}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	return failures;
}
