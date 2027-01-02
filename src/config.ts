// The user's pi-sbx configuration directory and its config file.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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
	/** Where the lizard adapter creates its Sandboxes and snapshots; user config only. The API key comes from `LIZARD_API_KEY` or the key file (`lizardKeyFile`). */
	lizard?: LizardConfig;
	/**
	 * Namespaces of host tools that codemode scripts in a Sandbox session may call, by namespace name; user config only
	 * (ADR-0015). A call to a tool without `annotations.readOnlyHint` asks the user unless `writeApproval` is "never".
	 */
	hostNamespaces?: Record<string, HostNamespaceConfig>;
	/** Gives ordinary sessions `sandbox_subagent` (default false); user config only (ADR-0016). */
	subagentSandboxes?: boolean;
}

export interface HostNamespaceConfig {
	/** "ask" (default): a tool without `annotations.readOnlyHint` asks the user first; "never": it runs without asking. */
	writeApproval?: "ask" | "never";
}

export interface LizardConfig {
	projectId: string;
	/** A snapshot restores only in its own region, so it is part of the snapshot's name (ADR-0014). */
	region: string;
}

/** Credentials are never part of it: they come from the AWS SDK's default chain on the host. */
export interface LambdaMicrovmConfig {
	region: string;
	/** Private bucket the image build zips go through (`pi-sbx-<account>-<region>`). */
	bucket: string;
	/** Role the service assumes to read the build zip. */
	buildRoleArn: string;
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

/**
 * Writes `file` aside, created exclusively ("wx": never through a symlink) with `mode`, then renames it over the old
 * one, so a failure never leaves it half written.
 */
export function writeFileAtomic(file: string, data: string, mode?: number) {
	const temp = join(dirname(file), `.tmp-${randomUUID()}`);
	try {
		writeFileSync(temp, data, { mode, flag: "wx" });
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** Why a config's `carry` or `postCopy` has the wrong type (user or project config), undefined when both are fine. */
export function carryPostCopyError({ carry, postCopy }: { carry?: unknown; postCopy?: unknown }): string | undefined {
	if (carry !== undefined && !(Array.isArray(carry) && carry.every((path) => typeof path === "string"))) return `"carry" must be a list of paths`;
	if (postCopy !== undefined && typeof postCopy !== "string") return `"postCopy" must be a command string`;
	return undefined;
}
