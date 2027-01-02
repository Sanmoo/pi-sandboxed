// The extension under test as an installed module: loaded by path from the agent settings, so it reaches
// subagent children (ADR-0001). Pi loads it with its own module loader, so the double comes through globalThis.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import type { SandboxAdapter } from "../../src/adapter.ts";

const DOUBLE = Symbol.for("pi-sandboxed:test-double");

export const installedDoublePath = new URL(import.meta.url).pathname;

/** Makes `adapter` the `double` adapter of every session that loads this module. */
export function installDouble(adapter: SandboxAdapter) {
	(globalThis as Record<symbol, unknown>)[DOUBLE] = adapter;
}

export default function (pi: ExtensionAPI) {
	const adapter = (globalThis as Record<symbol, unknown>)[DOUBLE] as SandboxAdapter;
	// Also under its own name, which a test may pick to be one that needs consent.
	createExtension({ double: adapter, [adapter.name]: adapter })(pi);
}
