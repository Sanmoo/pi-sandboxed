import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
// Removed at exit, not on dispose: Pi may still write into the agent dir after a session is disposed.
process.once("exit", () => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A temporary directory removed when the test process exits. */
export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-sbx-${prefix}-`));
	dirs.push(dir);
	return dir;
}
