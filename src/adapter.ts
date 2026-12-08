// The Sandbox adapter interface (spec #1, section "Contrato do Sandbox adapter").
// Every Sandbox adapter (docker, docker-dind, daytona, the test double) implements exactly this.
import type { Readable } from "node:stream";

/** Directory a Sandbox image is built from: a project's `.pi-sbx/<environment>/`, the user's default, or the built-in one. */
export interface SandboxEnvironment {
	dir: string;
}

/** A Sandbox profile's settings for its image, read by the lambda-microvm adapter only (validation keeps them off the others). */
export interface ImageSettings {
	architecture: "arm64" | "x86_64";
	/** The MicroVM's baseline memory, with 1 vCPU per 2048 MiB. */
	memoryMiB: 2048 | 4096 | 8192;
}

export type SandboxState = "running" | "stopped";

export interface SandboxInfo {
	id: string;
	state: SandboxState;
}

export interface ExecOptions {
	cwd: string;
	/** Per-command environment; nothing from the host is forwarded implicitly. */
	env?: Record<string, string>;
	/** Aborting rejects the returned promise. */
	signal?: AbortSignal;
	/** Output (stdout and stderr interleaved) as it arrives. */
	onData?: (data: Buffer) => void;
}

/** `costEstimate`'s rejection when the credentials lack `permission` to read it; recognised by `code` across module loaders. */
export class CostEstimateNotPermittedError extends Error {
	static readonly CODE = "PI_SBX_COST_NOT_PERMITTED";
	readonly code = CostEstimateNotPermittedError.CODE;
	readonly permission: string;
	constructor(permission: string, message: string) {
		super(message);
		this.permission = permission;
	}
}

/** A Cost estimate as shown to the user. */
export const formatCost = (usd: number) => (usd < 0.01 ? "<$0.01" : `~$${usd.toFixed(2)}`);

export interface SandboxAdapter {
	readonly name: string;
	/** Tools this adapter needs in every Sandbox on top of the base Contract (e.g. `dockerd`). */
	readonly contract?: readonly string[];
	/**
	 * Ensures the image for an Environment key exists, building it if missing (or always, with
	 * `rebuild`, picking up a newer base image); returns its reference. `image` is the profile's image settings, for the
	 * adapters that have them.
	 */
	ensureImage(
		environment: SandboxEnvironment,
		key: string,
		log: (line: string) => void,
		options?: { rebuild?: boolean; image?: ImageSettings },
	): Promise<string>;
	/**
	 * Creates and starts a Sandbox from an image; returns its id. `idleStopMinutes` (undefined: the adapter's default)
	 * is for adapters that implement `keepAlive`; the others ignore it.
	 */
	create(image: string, idleStopMinutes?: number): Promise<string>;
	stop(id: string): Promise<void>;
	resume(id: string): Promise<void>;
	destroy(id: string): Promise<void>;
	/**
	 * Keeps a Sandbox that would stop on its own (idle stop) running while the root session holds it; returns the
	 * function that ends that. Failures go to `warn`, never thrown. Adapters whose Sandboxes never stop on their own
	 * omit it.
	 */
	keepAlive?(id: string, warn: (message: string) => void, idleStopMinutes?: number): () => void;
	/**
	 * Runs `command` with bash inside the Sandbox. Resolves with the exit code (`null` if killed without one);
	 * rejects only when the command could not run (Sandbox unreachable) or was aborted.
	 */
	exec(id: string, command: string, options: ExecOptions): Promise<{ exitCode: number | null }>;
	/** Extracts a tar stream into `destination` (a directory inside the Sandbox). */
	send(id: string, tar: Readable, destination: string): Promise<void>;
	/** Returns a tar stream holding `source` (a file or directory inside the Sandbox) under its basename. */
	receive(id: string, source: string): Promise<Readable>;
	/**
	 * The Sandbox's Cost estimate: what it has cost over its whole life, in USD, as the provider estimates it at list
	 * price. Undefined while the provider has no figure yet; rejects with `CostEstimateNotPermittedError` when the
	 * credentials may not read it. Adapters that do not charge omit it.
	 */
	costEstimate?(id: string): Promise<number | undefined>;
	/**
	 * When the Sandbox ends on its own whatever its use (a cap on its life); undefined when it has no such end yet.
	 * Adapters whose Sandboxes live until destroyed omit it.
	 */
	endsAt?(id: string): Promise<Date | undefined>;
	/** Sandboxes this adapter created. */
	list(): Promise<SandboxInfo[]>;
}
