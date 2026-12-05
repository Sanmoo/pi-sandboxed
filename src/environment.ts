// Sandbox environments and their Environment key.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxEnvironment } from "./adapter.ts";
import { configDir } from "./config.ts";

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

export type EnvironmentSource = "project" | "user" | "built-in";

/**
 * The Sandbox environment for a session in `cwd`: the repository's `.pi-sbx/` if it has a Dockerfile, else the
 * user's default (`<config dir>/environment/`), else the built-in one. Its directory is the whole build context.
 */
export function findEnvironment(cwd: string): { environment: SandboxEnvironment; source: EnvironmentSource } {
	const project = join(repositoryRoot(cwd), ".pi-sbx");
	if (existsSync(join(project, "Dockerfile"))) return { environment: { dir: project }, source: "project" };
	const user = join(configDir(), "environment");
	if (existsSync(join(user, "Dockerfile"))) return { environment: { dir: user }, source: "user" };
	return { environment: BUILTIN_ENVIRONMENT, source: "built-in" };
}

/** The git work tree holding `cwd`, or `cwd` itself outside one. */
function repositoryRoot(cwd: string): string {
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return cwd;
	}
}
