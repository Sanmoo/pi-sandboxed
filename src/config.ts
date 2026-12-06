// The user's pi-sbx configuration directory and its config file.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** `$PI_SBX_CONFIG_DIR`, else `$XDG_CONFIG_HOME/pi-sbx`, else `~/.config/pi-sbx`. */
export function configDir(): string {
	return process.env.PI_SBX_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-sbx");
}

export interface Config {
	/** Sandbox adapter when `--adapter` is not given, in a repository without `.pi-sbx/config.json`. */
	adapter?: string;
	/** Gitignored paths (relative to the repository root) copied into a new Sandbox anyway. */
	carry?: string[];
	/** Command run in /workspace after the checkout is copied; its failure is only a warning. */
	postCopy?: string;
	/**
	 * Minutes without activity after which a remote Sandbox stops (default 10); the open root session keeps it alive.
	 * A profile's own `idleStopMinutes` overrides it. Read by adapters that implement `keepAlive`; the others ignore it.
	 */
	idleStopMinutes?: number;
	/** The AWS resources of the lambda-microvm adapter, saved by `pi-sbx lambda-microvm-setup`; user config only. */
	lambdaMicrovm?: LambdaMicrovmConfig;
}

/** Credentials are never part of it: they come from the AWS SDK's default chain on the host. */
export interface LambdaMicrovmConfig {
	region: string;
	/** Private bucket the image build zips go through (`pi-sbx-<account>-<region>`). */
	bucket: string;
	/** Role the service assumes to read the build zip. */
	buildRoleArn: string;
	architecture: "arm64" | "x86_64";
}

/** Reads `config.json` from the config dir; a missing file is an empty config. */
export function readConfig(): Config {
	const file = join(configDir(), "config.json");
	if (!existsSync(file)) return {};
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`Invalid pi-sbx config ${file}: ${(error as Error).message}`);
	}
}

/** The user config's `lambdaMicrovm` block; without it the adapter cannot run, and the error names the setup command. */
export function lambdaMicrovmConfig(): LambdaMicrovmConfig {
	const config = readConfig().lambdaMicrovm;
	if (!config) throw new Error(`the lambda-microvm adapter is not set up (no "lambdaMicrovm" in ${join(configDir(), "config.json")}): run pi-sbx lambda-microvm-setup`);
	return config;
}

/** Why a config's `carry` or `postCopy` has the wrong type (user or project config), undefined when both are fine. */
export function carryPostCopyError({ carry, postCopy }: { carry?: unknown; postCopy?: unknown }): string | undefined {
	if (carry !== undefined && !(Array.isArray(carry) && carry.every((path) => typeof path === "string"))) return `"carry" must be a list of paths`;
	if (postCopy !== undefined && typeof postCopy !== "string") return `"postCopy" must be a command string`;
	return undefined;
}
