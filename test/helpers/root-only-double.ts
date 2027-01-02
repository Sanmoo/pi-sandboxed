// The installed double as a child that does not load it sees it: only the first session of the process gets it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import installedDouble from "./installed-double.ts";

export const rootOnlyDoublePath = new URL(import.meta.url).pathname;

const LOADED = Symbol.for("pi-sandboxed:root-only-double");

/** Call before each session that should load it. */
export const resetRootOnlyDouble = () => void delete (globalThis as Record<symbol, unknown>)[LOADED];

export default function (pi: ExtensionAPI) {
	if ((globalThis as Record<symbol, unknown>)[LOADED]) return;
	(globalThis as Record<symbol, unknown>)[LOADED] = true;
	installedDouble(pi);
}
