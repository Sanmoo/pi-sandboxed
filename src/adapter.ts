// The Sandbox adapter interface (spec #1, section "Contrato do Sandbox adapter").
// Every Sandbox adapter (docker, docker-dind, daytona, the test double) implements exactly this.
import type { Readable } from "node:stream";

/** Directory a Sandbox image is built from: a project's `.pi-sbx/<environment>/`, the user's default, or the built-in one. */
export interface SandboxEnvironment {
	dir: string;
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

export interface SandboxAdapter {
	readonly name: string;
	/** Tools this adapter needs in every Sandbox on top of the base Contract (e.g. `dockerd`). */
	readonly contract?: readonly string[];
	/**
	 * Ensures the image for an Environment key exists, building it if missing (or always, with
	 * `rebuild`, picking up a newer base image); returns its reference.
	 */
	ensureImage(
		environment: SandboxEnvironment,
		key: string,
		log: (line: string) => void,
		options?: { rebuild?: boolean },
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
	/** Sandboxes this adapter created. */
	list(): Promise<SandboxInfo[]>;
}
