// Sandbox environments and their Environment key.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxEnvironment } from "./adapter.ts";

/** The minimal environment shipped in the package, used when neither the project nor the user defines one. */
export const BUILTIN_ENVIRONMENT: SandboxEnvironment = { dir: fileURLToPath(new URL("../environment", import.meta.url)) };

/** Canonical hash of the environment's files (sorted relative paths, each with its sha256) plus the adapter. */
export function environmentKey(environment: SandboxEnvironment, adapterName: string): string {
	const files = readdirSync(environment.dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(environment.dir.length + 1).split(sep).join("/"))
		.sort();
	const hash = createHash("sha256");
	for (const path of files) {
		const content = createHash("sha256").update(readFileSync(join(environment.dir, path))).digest("hex");
		hash.update(`${JSON.stringify(path)} ${content}\n`);
	}
	return hash.update(`adapter ${adapterName}\n`).digest("hex");
}
