// A thin client of Lizard's Sandboxes API (ADR-0014): only the calls the lizard adapter makes, each one request, with
// no retries, waits or defaults of its own (the SDK's hide behavior the adapter must control). The adapter waits for
// states itself, so a test double can answer at once. Runner traffic does not go through it.
import type { LizardSize } from "../adapter.ts";

/** A refusal by the API, with the HTTP status and Lizard's error code (`TRIAL_SIZE_RUNNING`, ...) when it gives one. */
export class LizardApiError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly body: Record<string, unknown>;
	constructor(status: number, body: Record<string, unknown>, message: string) {
		super(message);
		this.status = status;
		this.body = body;
		this.code = errorCode(body);
	}
}

/** The code of an error body: `code`, or `error` when that is one (the SDK's handleApiError). */
const errorCode = (body: Record<string, unknown>) =>
	typeof body.code === "string" ? body.code : typeof body.error === "string" && /^[A-Z][A-Z0-9_]*$/.test(body.error) ? body.error : undefined;

/** For `.catch`: a 404 (the Sandbox or snapshot is gone) gives undefined, any other error rejects. */
export function gone404(error: unknown): undefined {
	if (error instanceof LizardApiError && error.status === 404) return undefined;
	throw error;
}

export interface LizardSandboxInfo {
	sandboxId: string;
	/** `running`, `paused`, ... `failed`, `stopped`, `deleted`. */
	status?: string;
	pauseError?: string | null;
	region?: string;
	size?: string | null;
	pricePerHour?: number | null;
	/** Returned by `getSandbox` only, not by the list calls (spike #105). */
	metadata?: Record<string, string>;
}

export interface LizardSnapshot {
	id: string;
	name: string;
	region: string;
	/** `building`, `warming`, `ready`, `paused`, `suspended` or `failed`. */
	status: string;
	/** Unix ms. */
	createdAt: number;
	error?: string | null;
}

export interface LizardProject {
	id: string;
	name: string;
}

/** What the lizard adapter calls; tests pass a double. */
export interface LizardClient {
	/** The account's projects; `lizard-setup` also uses it to check the key (401 when invalid). */
	listProjects(): Promise<LizardProject[]>;
	createSandbox(input: {
		projectId: string;
		region: string;
		template: "base";
		snapshotId?: string;
		size: LizardSize;
		/** Always sent: without it the API sets no expiration (ADR-0014). */
		timeoutMs: number;
		metadata?: Record<string, string>;
	}): Promise<{ sandboxId: string }>;
	/** Rejects with status 404 once the Sandbox is killed or expired. */
	getSandbox(id: string): Promise<LizardSandboxInfo>;
	/** Queued: returns before the Sandbox is paused. */
	pauseSandbox(id: string): Promise<void>;
	/** Queued: returns before the Sandbox runs. */
	resumeSandbox(id: string): Promise<void>;
	/** A Sandbox already gone is no error. */
	killSandbox(id: string): Promise<void>;
	/** Sets the Sandbox's remaining life from now (its deadline). */
	setTimeout(id: string, timeoutMs: number): Promise<void>;
	exposePort(id: string, port: number): Promise<{ hostname: string; accessToken: string }>;
	/** The native exec, for short calls only (the service kills a command at 600 s); a string runs through a shell. */
	exec(id: string, cmd: string | string[], options?: { workdir?: string; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
	/** Creates the parent directories. */
	writeFile(id: string, path: string, data: Buffer): Promise<void>;
	snapshot(id: string, name: string): Promise<LizardSnapshot>;
	getSnapshot(snapshotId: string): Promise<LizardSnapshot>;
	listSnapshots(projectId: string): Promise<LizardSnapshot[]>;
	deleteSnapshot(snapshotId: string): Promise<void>;
}

/** The API at `$LIZARD_API_URL`, else https://lizard.build, authenticated by `apiKey`. */
export function createLizardClient(apiKey: string, fetch: typeof globalThis.fetch = globalThis.fetch): LizardClient {
	const api = new URL(process.env.LIZARD_API_URL || "https://lizard.build");
	// Plain http only for a local fake (tests): anywhere else the key would cross the network in clear.
	if (api.protocol !== "https:" && !(api.protocol === "http:" && ["localhost", "127.0.0.1"].includes(api.hostname))) {
		throw new Error(`LIZARD_API_URL must be an https: URL, got ${api.origin}`);
	}
	const base = api.href.replace(/\/$/, "");
	const call = async <T>(method: string, path: string, body?: object): Promise<T> => {
		const response = await fetch(`${base}${path}`, {
			method,
			headers: { "X-API-Key": apiKey, ...(body && { "Content-Type": "application/json" }) },
			body: body && JSON.stringify(body),
		}).catch((error) => {
			throw new Error(`could not reach ${base}: ${error.cause?.message ?? error.message}`);
		});
		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : undefined;
		} catch {
			parsed = undefined;
		}
		if (!response.ok) {
			const errorBody = ((typeof parsed === "object" && parsed) || {}) as Record<string, unknown>;
			const { message, error } = errorBody;
			const why = typeof message === "string" ? message : typeof error === "string" ? error : text.trim();
			const code = errorCode(errorBody);
			throw new LizardApiError(response.status, errorBody, `Lizard API ${method} ${path}: HTTP ${response.status}${code ? ` ${code}` : ""}: ${why}`);
		}
		return parsed as T;
	};
	const sandbox = (id: string) => `/api/sandboxes/${encodeURIComponent(id)}`;
	return {
		listProjects: () => call("GET", "/api/projects"),
		createSandbox: (input) => call("POST", "/api/sandboxes", input),
		getSandbox: (id) => call("GET", sandbox(id)),
		pauseSandbox: async (id) => void (await call("POST", `${sandbox(id)}/pause`)),
		resumeSandbox: async (id) => void (await call("POST", `${sandbox(id)}/resume`)),
		killSandbox: async (id) => void (await call("DELETE", sandbox(id)).catch(gone404)),
		setTimeout: async (id, timeoutMs) => void (await call("POST", `${sandbox(id)}/timeout`, { timeoutMs })),
		exposePort: (id, port) => call("POST", `${sandbox(id)}/expose/${port}`),
		exec: (id, cmd, { workdir, timeoutMs } = {}) => call("POST", `${sandbox(id)}/exec`, { cmd, workdir, timeoutMs }),
		writeFile: async (id, path, data) => void (await call("POST", `${sandbox(id)}/files`, { path, content: data.toString("base64"), encoding: "base64" })),
		// One warm copy: the SDK's default of 5 makes waiting for readiness wait for all of them (ADR-0014).
		snapshot: (id, name) => call("POST", `${sandbox(id)}/snapshot`, { name, poolSize: 1 }),
		getSnapshot: (snapshotId) => call("GET", `/api/sandbox-snapshots/${encodeURIComponent(snapshotId)}`),
		listSnapshots: (projectId) => call("GET", `/api/projects/${encodeURIComponent(projectId)}/snapshots`),
		deleteSnapshot: async (snapshotId) => void (await call("DELETE", `/api/sandbox-snapshots/${encodeURIComponent(snapshotId)}`).catch(gone404)),
	};
}
