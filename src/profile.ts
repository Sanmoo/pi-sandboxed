// Sandbox profiles: which adapter and Sandbox environment a root session opens, from what the user typed, the
// project's `.pi-sbx/config.json` and the user config (ADR-0006).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ARCHITECTURES, DEFAULT_IMAGE, DEFAULT_LIZARD_SIZE, type ImageSettings, LIZARD_SIZES, type LizardSize, MEMORY_SIZES, type SandboxAdapter, type SandboxEnvironment } from "./adapter.ts";
import { carryPostCopyError, readConfig } from "./config.ts";
import { type EnvironmentSource, fallbackEnvironment, repositoryRoot } from "./environment.ts";

export const DEFAULT_ADAPTER = "docker";
/** The only adapter whose profiles have image settings (`architecture`, `memoryMiB`). */
const IMAGE_SETTINGS_ADAPTER = "lambda-microvm";
/** The only adapter whose profiles have a `size`. */
const SIZE_ADAPTER = "lizard";

/** What the user typed on `pi-sbx`: `-P`/`--profile` and `--adapter` (never both), and `--recreate`. */
export interface ProfileRequest {
	profile?: string;
	adapter?: string;
	/** Replace a resumed session's Sandbox with a new one of the resolved profile. */
	recreate?: boolean;
}

export interface ProjectProfile {
	adapter: string;
	/** Directory name under `.pi-sbx/`; without it, the user's default environment or the built-in one. */
	environment?: string;
	/** Overrides the user config's `idleStopMinutes` for this profile. */
	idleStopMinutes?: number;
	/** Added to the project's top-level `carry` (ADR-0011). */
	carry?: string[];
	/** Replaces the project's top-level `postCopy`; `""` runs none (ADR-0011). */
	postCopy?: string;
	/** The MicroVM's architecture (default arm64); lambda-microvm profiles only. */
	architecture?: ImageSettings["architecture"];
	/** The MicroVM's baseline memory (default 2048); lambda-microvm profiles only. */
	memoryMiB?: ImageSettings["memoryMiB"];
	/** The Sandbox's size (default small), set at restore and not part of the Environment key; lizard profiles only. */
	size?: LizardSize;
}

/** The project's `.pi-sbx/config.json`. */
export interface ProjectConfig {
	/** Optional with a single profile. */
	default?: string;
	/** Ignored paths copied into a new Sandbox, after the user config's; only with the user's consent (ADR-0007). */
	carry?: string[];
	/** Run in /workspace after the user config's `postCopy`. */
	postCopy?: string;
	profiles: Record<string, ProjectProfile>;
}

export interface ResolvedProfile {
	/** Undefined for the implicit profile (no project config) and an ad hoc `--adapter`. */
	name?: string;
	adapterName: string;
	adapter: SandboxAdapter;
	environment: SandboxEnvironment;
	source: EnvironmentSource;
	/** For adapters that implement `keepAlive`; undefined means the adapter's default. */
	idleStopMinutes?: number;
	/** The project config's top-level `carry` plus the profile's, and the profile's `postCopy` or else the top-level one. */
	carry?: string[];
	postCopy?: string;
	/** The image settings, for the adapter that has them (lambda-microvm); the defaults unless the profile sets them. */
	image?: ImageSettings;
	/** The Sandbox's size, for the adapter that has one (lizard); the default unless the profile sets it. */
	size?: LizardSize;
	/** What the project config sets that is ignored, to show the user. */
	warnings?: string[];
}

/** Resolves the session's profile; every invalid config or request throws an error naming the fix. */
export function resolveProfile(cwd: string, request: ProfileRequest, adapters: Record<string, SandboxAdapter>): ResolvedProfile {
	const dir = join(repositoryRoot(cwd), ".pi-sbx");
	if (existsSync(join(dir, "Dockerfile"))) {
		throw new Error(
			`${join(dir, "Dockerfile")} is the old layout: move it, with the files it builds from, to .pi-sbx/<name>/ ` +
				`and declare a profile in .pi-sbx/config.json, e.g. {"profiles": {"<name>": {"adapter": "docker", "environment": "<name>"}}}`,
		);
	}
	const project = readProjectConfig(join(dir, "config.json"), Object.keys(adapters));
	if (!project) {
		if (request.profile !== undefined) throw new Error(`profile "${request.profile}" not found: ${join(dir, "config.json")} does not exist`);
		const adapterName = request.adapter ?? readConfig().adapter ?? DEFAULT_ADAPTER;
		return completeProfile({ adapterName, adapters, dir });
	}
	const names = Object.keys(project.profiles);
	if (project.default !== undefined && !names.includes(project.default)) {
		throw new Error(`default profile "${project.default}" is not in .pi-sbx/config.json; profiles: ${names.join(", ")}`);
	}
	const name = request.profile ?? project.default ?? (names.length === 1 ? names[0] : undefined);
	if (name === undefined) {
		throw new Error(`.pi-sbx/config.json has several profiles (${names.join(", ")}) and no "default": set one, or choose with -P <profile>`);
	}
	const profile = project.profiles[name];
	if (!profile) throw new Error(`profile "${name}" not found in .pi-sbx/config.json; profiles: ${names.join(", ")}`);
	const { environment } = profile;
	// A cloned repository must not point the adapter at someone else's cloud resources (#35).
	const ignored = [
		...("lambdaMicrovm" in project
			? [`.pi-sbx/config.json sets "lambdaMicrovm", which is ignored: the lambda-microvm adapter reads it only from your user config (pi-sbx lambda-microvm-setup)`]
			: []),
		...("lizard" in project ? [`.pi-sbx/config.json sets "lizard", which is ignored: the lizard adapter reads it only from your user config`] : []),
		// Nor widen what a Sandbox session reaches on the host (ADR-0015).
		...("hostNamespaces" in project ? [`.pi-sbx/config.json sets "hostNamespaces", which is ignored: only your user config lists them`] : []),
		...("subagentSandboxes" in project ? [`.pi-sbx/config.json sets "subagentSandboxes", which is ignored: only your user config turns it on`] : []),
	];
	// An ad hoc `--adapter` keeps the default profile's environment but is not that profile: only the top-level carry and postCopy.
	const choice =
		request.adapter !== undefined
			? { adapterName: request.adapter, carry: project.carry, postCopy: project.postCopy }
			: {
					name,
					adapterName: profile.adapter,
					idleStopMinutes: profile.idleStopMinutes,
					carry: [...new Set([...(project.carry ?? []), ...(profile.carry ?? [])])],
					postCopy: profile.postCopy ?? project.postCopy,
					architecture: profile.architecture,
					memoryMiB: profile.memoryMiB,
					size: profile.size,
				};
	const resolved = completeProfile({ ...choice, environment, adapters, dir });
	const warnings = [...ignored, ...(resolved.warnings ?? [])];
	return { ...resolved, warnings: warnings.length ? warnings : undefined };
}

interface ProfileChoice {
	name?: string;
	adapterName: string;
	/** Directory name under `dir`; without it, the user's default environment or the built-in one. */
	environment?: string;
	/** The profile's own; without it, the user config's. */
	idleStopMinutes?: number;
	carry?: string[];
	postCopy?: string;
	/** The profile's own; without them, the defaults. */
	architecture?: ImageSettings["architecture"];
	memoryMiB?: ImageSettings["memoryMiB"];
	size?: LizardSize;
	adapters: Record<string, SandboxAdapter>;
	/** The repository's `.pi-sbx/`. */
	dir: string;
}

/** Turns the chosen adapter, environment and settings into a ResolvedProfile: looks up the adapter, its idleStopMinutes and the environment's Dockerfile. */
function completeProfile({ name, adapterName, environment, idleStopMinutes: profileIdleStopMinutes, carry, postCopy, architecture = DEFAULT_IMAGE.architecture, memoryMiB = DEFAULT_IMAGE.memoryMiB, size = DEFAULT_LIZARD_SIZE, adapters, dir }: ProfileChoice): ResolvedProfile {
	const adapter = adapters[adapterName];
	if (!adapter) throw new Error(`unknown Sandbox adapter "${adapterName}"; expected one of: ${Object.keys(adapters).join(", ")}`);
	const idleStopMinutes = adapter.keepAlive ? (profileIdleStopMinutes ?? globalIdleStopMinutes()) : undefined;
	const image = adapterName === IMAGE_SETTINGS_ADAPTER ? { architecture, memoryMiB } : undefined;
	// The architecture moved from the user config to the profile (#88).
	const userBlock = image && readConfig().lambdaMicrovm;
	const warnings =
		userBlock && "architecture" in userBlock
			? [`your pi-sbx config sets "lambdaMicrovm.architecture", which is ignored: the architecture belongs to the Sandbox profile ("architecture" in .pi-sbx/config.json); run pi-sbx lambda-microvm-setup to drop it`]
			: undefined;
	const resolved = { name, adapterName, adapter, idleStopMinutes, carry, postCopy, image, size: adapterName === SIZE_ADAPTER ? size : undefined, warnings };
	if (environment === undefined) return { ...resolved, ...fallbackEnvironment(adapter.contract) };
	const environmentDir = join(dir, environment);
	if (!existsSync(join(environmentDir, "Dockerfile"))) {
		throw new Error(`Sandbox environment "${environment}" has no Dockerfile: create ${join(environmentDir, "Dockerfile")}`);
	}
	return { ...resolved, environment: { dir: environmentDir }, source: "project" };
}

/** The user config's `idleStopMinutes`, read only for adapters that use it, as before profiles. */
function globalIdleStopMinutes(): number | undefined {
	const minutes = readConfig().idleStopMinutes;
	if (minutes !== undefined && !isPositiveNumber(minutes)) {
		throw new Error(`pi-sbx config: idleStopMinutes must be a positive number of minutes, got ${JSON.stringify(minutes)}`);
	}
	return minutes;
}

/** The project config in `file`, undefined when there is none; a malformed one, or a profile naming none of `adapterNames`, throws. */
function readProjectConfig(file: string, adapterNames: string[]): ProjectConfig | undefined {
	if (!existsSync(file)) return undefined;
	let config: unknown;
	try {
		config = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`invalid project config ${file}: ${(error as Error).message}`);
	}
	const invalid = (why: string) => new Error(`invalid project config ${file}: ${why}`);
	if (!isObject(config)) throw invalid("expected a JSON object");
	if (config.default !== undefined && typeof config.default !== "string") throw invalid(`"default" must be a profile name`);
	const carryPostCopy = carryPostCopyError(config);
	if (carryPostCopy) throw invalid(carryPostCopy);
	if (!isObject(config.profiles) || Object.keys(config.profiles).length === 0) throw invalid(`"profiles" must name at least one profile`);
	for (const [name, profile] of Object.entries(config.profiles)) {
		if (!isObject(profile) || typeof profile.adapter !== "string") throw invalid(`profile "${name}" needs an "adapter"`);
		if (!adapterNames.includes(profile.adapter)) {
			throw invalid(`profile "${name}": unknown Sandbox adapter "${profile.adapter}"; expected one of: ${adapterNames.join(", ")}`);
		}
		// A plain directory name keeps every environment inside `.pi-sbx/`.
		if (profile.environment !== undefined && (typeof profile.environment !== "string" || !/^(?!\.\.?$)[^/\\]+$/.test(profile.environment))) {
			throw invalid(`profile "${name}": "environment" must be the name of a directory in .pi-sbx/`);
		}
		if (profile.idleStopMinutes !== undefined && !isPositiveNumber(profile.idleStopMinutes)) {
			throw invalid(`profile "${name}": "idleStopMinutes" must be a positive number of minutes, got ${JSON.stringify(profile.idleStopMinutes)}`);
		}
		if (profile.architecture !== undefined) {
			if (profile.adapter !== IMAGE_SETTINGS_ADAPTER) throw invalid(`profile "${name}": "architecture" is for the ${IMAGE_SETTINGS_ADAPTER} adapter only`);
			if (!ARCHITECTURES.some((architecture) => architecture === profile.architecture)) {
				throw invalid(`profile "${name}": "architecture" must be ${ARCHITECTURES.join(" or ")}, got ${JSON.stringify(profile.architecture)}`);
			}
		}
		if (profile.memoryMiB !== undefined) {
			if (profile.adapter !== IMAGE_SETTINGS_ADAPTER) throw invalid(`profile "${name}": "memoryMiB" is for the ${IMAGE_SETTINGS_ADAPTER} adapter only`);
			if (!MEMORY_SIZES.some((size) => size === profile.memoryMiB)) {
				throw invalid(`profile "${name}": "memoryMiB" must be one of ${MEMORY_SIZES.join(", ")}, got ${JSON.stringify(profile.memoryMiB)}`);
			}
		}
		if (profile.size !== undefined) {
			if (profile.adapter !== SIZE_ADAPTER) throw invalid(`profile "${name}": "size" is for the ${SIZE_ADAPTER} adapter only`);
			if (!LIZARD_SIZES.some((size) => size === profile.size)) {
				throw invalid(`profile "${name}": "size" must be one of ${LIZARD_SIZES.join(", ")}, got ${JSON.stringify(profile.size)}`);
			}
		}
		const profileCarryPostCopy = carryPostCopyError(profile);
		if (profileCarryPostCopy) throw invalid(`profile "${name}": ${profileCarryPostCopy}`);
	}
	return config as unknown as ProjectConfig;
}

const isPositiveNumber = (value: unknown) => typeof value === "number" && value > 0 && Number.isFinite(value);
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
