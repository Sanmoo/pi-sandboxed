// The agent's context block: a short `<sandbox>` system prompt section added on every run in sandbox mode.
// It names no tool, so it never mentions one that is inactive.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config.ts";
import { WORKSPACE } from "./sandbox.ts";

export const CONTEXT_SECTION = "sandbox";

/** The block's text; `APPEND_SYSTEM.md` from the pi-sbx config dir is read each time so edits apply on the next run. */
export function contextBlock(adapterName: string, optionalClis: string[], extra: string[] = []): string {
	const appendFile = join(configDir(), "APPEND_SYSTEM.md");
	return [
		`Your tools run inside an isolated Sandbox (adapter: ${adapterName}), not on the user's machine. The repository is checked out at ${WORKSPACE}.`,
		`Optional CLIs available in the Sandbox: ${optionalClis.length ? optionalClis.join(", ") : "none"}.`,
		"Commit your work with git as you go: only commits reach the user's repository; uncommitted changes stay in the Sandbox.",
		"Remote-tracking refs are not copied: origin/* does not exist until you run `git fetch origin`, so run it before comparing against origin/*.",
		...extra,
		existsSync(appendFile) ? readFileSync(appendFile, "utf8").trim() : "",
	]
		.filter(Boolean)
		.join("\n");
}
