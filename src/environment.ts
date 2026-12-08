// Sandbox environments and their Environment key.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageSettings, SandboxEnvironment } from "./adapter.ts";
import { configDir } from "./config.ts";

/** The minimal environment shipped in the package, used when neither the project nor the user defines one. */
export const BUILTIN_ENVIRONMENT: SandboxEnvironment = { dir: fileURLToPath(new URL("../environment", import.meta.url)) };
/** The built-in environment for adapters whose Contract needs `dockerd` (docker-dind, daytona): the minimal one plus Docker. */
export const BUILTIN_DOCKERD_ENVIRONMENT: SandboxEnvironment = {
	dir: fileURLToPath(new URL("../environment-dockerd", import.meta.url)),
};

/** The built-in environment for adapters whose Contract needs `python3` (lambda-microvm): the minimal one plus Python. */
export const BUILTIN_PYTHON_ENVIRONMENT: SandboxEnvironment = {
	dir: fileURLToPath(new URL("../environment-python", import.meta.url)),
};

/**
 * Canonical hash of the environment's files (sorted relative paths, each with its sha256) plus the adapter, followed by
 * the profile's image settings when the adapter has them (readable, so an image's name tells its architecture and memory).
 */
export function environmentKey(environment: SandboxEnvironment, adapterName: string, image?: ImageSettings): string {
	const files = readdirSync(environment.dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(environment.dir.length + 1).split(sep).join("/"))
		.sort();
	const hash = createHash("sha256");
	for (const path of files) {
		const content = createHash("sha256").update(readFileSync(join(environment.dir, path))).digest("hex");
		hash.update(`${JSON.stringify(path)} ${content}\n`);
	}
	const key = hash.update(`adapter ${adapterName}\n`).digest("hex");
	return image ? `${key}-${image.architecture}-${image.memoryMiB}` : key;
}

export type EnvironmentSource = "project" | "user" | "built-in";

/**
 * The Sandbox environment of a profile that names none: the user's default (`<config dir>/environment/`), else
 * the built-in one for the adapter's Contract extras (`SandboxAdapter.contract`). Its directory is the whole build context.
 */
export function fallbackEnvironment(contract: readonly string[] = []): { environment: SandboxEnvironment; source: EnvironmentSource } {
	const user = join(configDir(), "environment");
	if (existsSync(join(user, "Dockerfile"))) return { environment: { dir: user }, source: "user" };
	const builtin = contract.includes("dockerd")
		? BUILTIN_DOCKERD_ENVIRONMENT
		: contract.includes("python3")
			? BUILTIN_PYTHON_ENVIRONMENT
			: BUILTIN_ENVIRONMENT;
	return { environment: builtin, source: "built-in" };
}

/** The git work tree holding `cwd`, or `cwd` itself outside one. */
export function repositoryRoot(cwd: string): string {
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return cwd;
	}
}
