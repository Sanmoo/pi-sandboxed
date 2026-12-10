// The `daytona` Sandbox adapter: a remote Sandbox on Daytona v2 (ADR-0004), from an image built out of the Sandbox
// environment, operated through the Daytona SDK. The API key is read from the host's DAYTONA_API_KEY, else from
// `<config dir>/daytona-api-key`, and only ever given to the SDK client and the Daytona API.
//
// Portions derived from @daytona/pi (https://github.com/daytona/integrations), Copyright Daytona Platforms Inc.
// SPDX-License-Identifier: Apache-2.0. Modified for pi-sandboxed; see NOTICE.
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CostEstimateNotPermittedError, type SandboxAdapter, type SandboxInfo, type UnusedImage } from "../adapter.ts";
import { configDir } from "../config.ts";
import { DEFAULT_IDLE_STOP_MINUTES, WORKSPACE } from "../sandbox.ts";
import { quote } from "../shell.ts";
import { ADAPTER_LABEL, EXEC_WRAPPER } from "./docker.ts";

/** Images are named `pi-sbx-<Environment key>`. */
export const IMAGE_PREFIX = "pi-sbx-";
const NO_KEY = () =>
	`DAYTONA_API_KEY is not set and ${daytonaKeyFile()} is missing: the daytona adapter needs a Daytona API key on the host (it never enters the Sandbox)`;

/** Where the Daytona API key can be kept instead of DAYTONA_API_KEY (owner-only permissions advised). */
export const daytonaKeyFile = () => join(configDir(), "daytona-api-key");

/** DAYTONA_API_KEY, else the key file's content; undefined when neither has one. */
export function daytonaApiKey(): string | undefined {
	const file = daytonaKeyFile();
	return process.env.DAYTONA_API_KEY || (existsSync(file) && readFileSync(file, "utf8").trim()) || undefined;
}
/** Daytona's spending API (per-Sandbox lifetime estimates); it has no override, unlike DAYTONA_V2_API_URL. */
const SPENDING_API_URL = "https://analytics.api.daytona.com/usage/spending";
/** Custom images only work on amd64 for now (ADR-0004). */
const ARCH = "amd64";
const BUILD_TAIL_LINES = 30;
/** Daytona leaves a build `pending` when no host serves its architecture, so pi-sbx bounds the wait itself. */
const BUILD_TIMEOUT_SECONDS = 15 * 60;
/**
 * v2's wall-clock timeout cannot be disabled; the heartbeat re-anchors it, so it only fires once the host is gone, as
 * a backstop behind idle stop. Counted in idle intervals.
 */
const TIMEOUT_IDLE_INTERVALS = 2;
/** Heartbeats per idle interval: several, so one or two failed beats do not let the Sandbox stop. */
const BEATS_PER_IDLE_INTERVAL = 5;
/** How many times an upload is sent before a partial one fails the transfer. */
const UPLOAD_ATTEMPTS = 3;
/** How many times a read-only API call is sent before a dropped connection fails it. */
const READ_ATTEMPTS = 3;
/** The pause before the next attempt, longer after each one. */
const READ_RETRY_MS = 500;
/** Image states of a build or pull still under way: waited for, not deleted. */
const IMAGE_PENDING_STATES = ["pending", "building"];
/** An image updated more recently may be one a session just built and has not created its Sandbox from yet. */
const IMAGE_SETTLE_MS = 15 * 60_000;
/**
 * Runs docker.ts's wrapper ($3) as a bash background job, so it leads its own process group (`set -m`) and the pid it
 * records first thing lets an abort kill the whole group.
 */
const EXEC_JOB = 'set -m; sh -c "$3" sh "$1" "$2" 2>&1 & wait $!';
/** Waits briefly for the pid file, in case the abort came before the wrapper wrote it, then kills the group. */
const EXEC_KILL = 'i=0; while [ ! -s "$1" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done; kill -TERM -"$(cat "$1")"; rm -f "$1"';
/**
 * Daytona states in which a Sandbox is not running and can be resumed or pruned; `destroy*` ones are gone. Any other
 * state, unknown ones included, counts as running, so prune leaves it alone.
 */
const STOPPED_STATES = ["stopped", "paused", "error"];
const GONE_STATES = ["destroyed", "destroying"];
/** States on the way to another one: a resume waits for them to settle first. */
const TRANSITIONAL_STATES = ["queued", "creating", "starting", "stopping", "pausing"];
type SettledState = "started" | "stopped" | "paused";
const SETTLED_STATES: SettledState[] = ["started", "stopped", "paused"];

type LifecyclePolicy = { idleExpirySeconds: number; onIdleTimeout: "stop"; timeoutSeconds: number; onTimeout: "stop" };

/** Idle stop after `idleStopMinutes` (validated by the profile resolution), with the wall clock some intervals behind it. */
function lifecyclePolicy(minutes = DEFAULT_IDLE_STOP_MINUTES): LifecyclePolicy {
	// Daytona raises anything below a minute to a minute.
	const idle = Math.max(60, Math.round(minutes * 60));
	return { idleExpirySeconds: idle, onIdleTimeout: "stop", timeoutSeconds: TIMEOUT_IDLE_INTERVALS * idle, onTimeout: "stop" };
}

interface RunOptions {
	cwd: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
}

/** The part of a Daytona v2 Sandbox this adapter uses. */
interface DaytonaSandbox {
	id: string;
	state?: string;
	/** The image it was created from; undefined for a snapshot restore. */
	image?: { id: string };
	refreshData(): Promise<void>;
	start(): Promise<void>;
	wait(options: { until: SettledState[] }): Promise<unknown>;
	stop(): Promise<void>;
	delete(): Promise<void>;
	updateLifecyclePolicy(options: LifecyclePolicy): Promise<unknown>;
	resetIdleTimer(): Promise<unknown>;
	docker: { waitUntilReady(): Promise<unknown> };
	process: { run(command: string, options: RunOptions): Promise<{ exitCode?: number; reason?: string; output: string }> };
	fs: {
		uploadFile(localPath: string, remotePath: string): Promise<void>;
		downloadFile(remotePath: string, localPath: string): Promise<void>;
	};
}

interface DaytonaImage {
	id: string;
	name?: string;
	status: string;
	region: string;
	error?: string;
	bytes?: number;
	createdAt: string;
	updatedAt: string;
}

/** The part of the Daytona v2 client (`daytona.v2`) this adapter uses. */
interface DaytonaClient {
	images: {
		get(ref: string, options?: { wait: "ready"; timeoutSeconds: number }): Promise<DaytonaImage>;
		buildFromContext(context: string, options: { name: string; region: string; cpuArch: typeof ARCH }): Promise<DaytonaImage>;
		followBuildLogs(id: string, options: { onLogs: (chunk: string) => void; signal: AbortSignal; timeoutSeconds: number }): Promise<unknown>;
		delete(id: string): Promise<void>;
		iter(): AsyncIterable<DaytonaImage>;
	};
	create(
		image: string,
		options: {
			labels: Record<string, string>;
			region: string;
			cpuArch: typeof ARCH;
			user: string;
			persistent: boolean;
			lifecyclePolicy: LifecyclePolicy;
		},
	): Promise<DaytonaSandbox>;
	get(id: string): Promise<DaytonaSandbox>;
	searchIter(options?: { labels: Record<string, string> }): AsyncIterable<DaytonaSandbox>;
}

/** The part of `@daytona/sdk` (root and `/v2`) this adapter uses (tests pass a double). */
export interface DaytonaSdk {
	Daytona: new (config: { apiKey: string }) => { v2: DaytonaClient };
	DEFAULT_V2_API_URL: string;
	ImageBuilder: { fromDockerfile(dockerfile: string): { entrypoint(...args: string[]): { toDockerfile(): string } } };
}

export interface DaytonaAdapterOptions {
	/** Extra labels on every Sandbox; `list()` only returns Sandboxes carrying all of them (tests use this). */
	labels?: Record<string, string>;
	/** Defaults to `@daytona/sdk`, loaded on first use so other adapters never pay for it. */
	sdk?: DaytonaSdk;
	/** Reads the CPU catalog and the spending API, which the SDK does not wrap; defaults to the global fetch. */
	fetch?: typeof globalThis.fetch;
}

export function createDaytonaAdapter({ labels = {}, sdk, fetch = globalThis.fetch }: DaytonaAdapterOptions = {}): SandboxAdapter {
	const allLabels = { [ADAPTER_LABEL]: "daytona", ...labels };
	const loadSdk = async (): Promise<DaytonaSdk> => {
		if (sdk) return sdk;
		const [{ Daytona, DEFAULT_V2_API_URL }, { ImageBuilder }] = await Promise.all([import("@daytona/sdk"), import("@daytona/sdk/v2")]);
		return { Daytona, DEFAULT_V2_API_URL, ImageBuilder };
	};
	const apiKey = () => {
		const key = daytonaApiKey();
		if (!key) throw new Error(NO_KEY());
		return key;
	};
	let client: Promise<DaytonaClient> | undefined;
	const daytona = async () => {
		const key = apiKey();
		// A failed start is forgotten, so the next call tries again.
		return (client ??= loadSdk()
			.then(({ Daytona }) => new Daytona({ apiKey: key }).v2)
			.catch((error) => {
				client = undefined;
				throw error;
			}));
	};
	/** The first leaf region that serves amd64: images need a leaf region, and one that cannot run them never fails. */
	const region = async () => {
		const url = `${process.env.DAYTONA_V2_API_URL || (await loadSdk()).DEFAULT_V2_API_URL}/cpu-catalog`;
		const { arches } = await retryDropped("reading the CPU catalog", async () => {
			const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey()}` }, signal: AbortSignal.timeout(60_000) });
			if (!response.ok) throw new Error(`Daytona CPU catalog: HTTP ${response.status} ${await response.text()}`);
			return (await response.json()) as { arches: { id: string; available: boolean; region_ids: string[] }[] };
		});
		const found = arches.find((a) => a.id === ARCH && a.available)?.region_ids[0];
		if (!found) throw new Error(`no Daytona region serves ${ARCH}, the only architecture the daytona adapter supports`);
		return found;
	};
	const get = async (id: string) => (await daytona()).get(id);
	/** Lookups (and resumes) under way, shared by concurrent operations on the same Sandbox. */
	const resuming = new Map<string, Promise<DaytonaSandbox>>();
	/**
	 * The Sandbox, started again first if idle stop (or the wall clock) stopped it. Toolbox calls are not left to
	 * `wakeOnRequest`: its contract says nothing of blocking until started or of dockerd, a manual start does.
	 */
	const running = (id: string): Promise<DaytonaSandbox> => {
		const pending = resuming.get(id);
		if (pending) return pending;
		const lookup = (async () => {
			const sandbox = await get(id);
			if (sandbox.state === "started") return sandbox;
			const found = sandbox.state;
			try {
				if (TRANSITIONAL_STATES.includes(sandbox.state ?? "")) await sandbox.wait({ until: SETTLED_STATES });
				if (sandbox.state !== "started") await sandbox.start();
				await dockerReady(sandbox);
			} catch (error) {
				throw new Error(`Daytona Sandbox ${id} is ${found} and could not be resumed: ${(error as Error).message}`, { cause: error });
			}
			return sandbox;
		})().finally(() => resuming.delete(id));
		resuming.set(id, lookup);
		return lookup;
	};
	/** Sandboxes this adapter deleted: search, eventually consistent, may still show them alive for a while. */
	const destroyed = new Set<string>();
	/** The ids of the images the organization's Sandboxes (any label: other tools' too) were created from. */
	const usedImages = async (removing: Set<string>) => {
		const used = new Set<string>();
		for await (const sandbox of (await daytona()).searchIter()) {
			if (GONE_STATES.includes(sandbox.state ?? "") || removing.has(sandbox.id) || destroyed.has(sandbox.id)) continue;
			// Search may not have it yet; a read does, unless the Sandbox was restored from a snapshot.
			if (!sandbox.image) {
				try {
					await sandbox.refreshData();
				} catch (error) {
					if ((error as { statusCode?: number }).statusCode === 404) continue;
					throw error;
				}
			}
			if (sandbox.image) used.add(sandbox.image.id);
		}
		return used;
	};
	/** A pi-sbx image no Sandbox in `used` came from, neither building nor just built. */
	const isUnused = (image: DaytonaImage, used: Set<string>) =>
		!!image.name?.startsWith(IMAGE_PREFIX) &&
		!IMAGE_PENDING_STATES.includes(image.status) &&
		Date.now() - Date.parse(image.updatedAt) >= IMAGE_SETTLE_MS &&
		!used.has(image.id);

	return {
		name: "daytona",
		contract: ["dockerd"],

		async ensureImage(environment, key, log, { rebuild = false } = {}) {
			const { images } = await daytona();
			const name = `${IMAGE_PREFIX}${key}`;
			const timedOut = (status: string) =>
				`Daytona image ${name} did not finish within ${BUILD_TIMEOUT_SECONDS / 60} minutes (still ${status}); a build Daytona has no ${ARCH} host for stays pending. Retry later or with --rebuild.`;
			/** Waits for a build to settle; a timeout becomes a clear error. */
			const settled = (image: DaytonaImage) =>
				images.get(image.id, { wait: "ready", timeoutSeconds: BUILD_TIMEOUT_SECONDS }).catch((error) => {
					if ((error as { code?: string }).code === "REQUEST_TIMEOUT") throw new Error(timedOut(image.status), { cause: error });
					throw error;
				});
			let existing = await retryDropped(`reading image ${name}`, () => images.get(name)).catch((error) => {
				if ((error as { statusCode?: number }).statusCode === 404) return undefined;
				throw error;
			});
			if (!rebuild && existing) {
				// Another session may be building the same image.
				if (IMAGE_PENDING_STATES.includes(existing.status)) {
					log(`waiting for image ${name} (${existing.status})`);
					existing = await settled(existing);
				}
				if (existing.status === "ready") return name;
			}
			// A rebuild, or an image in a failed (or otherwise unusable) state.
			if (existing) await images.delete(existing.id);
			log(`building image ${name} from ${environment.dir}${rebuild ? " (rebuild)" : ""}`);
			const { ImageBuilder } = await loadSdk();
			const buildRegion = await region();
			// The context is a copy of the environment directory, only, with pi-sbx's entrypoint replacing the image's so
			// any image stays up.
			const context = await mkdtemp(join(tmpdir(), "pi-sbx-daytona-context-"));
			let image: DaytonaImage;
			try {
				await cp(environment.dir, context, { recursive: true, verbatimSymlinks: true });
				const dockerfile = await readFile(join(environment.dir, "Dockerfile"), "utf8");
				await writeFile(join(context, "Dockerfile"), ImageBuilder.fromDockerfile(dockerfile).entrypoint("sleep", "infinity").toDockerfile());
				image = await images.buildFromContext(context, { name, region: buildRegion, cpuArch: ARCH });
			} finally {
				await rm(context, { recursive: true, force: true });
			}

			const tail: string[] = [];
			const onLogs = (chunk: string) => {
				for (const line of chunk.split("\n")) {
					if (/^(#\d+ \[|Step \d+\/)/.test(line)) log(line);
					tail.push(line);
					if (tail.length > BUILD_TAIL_LINES) tail.shift();
				}
			};
			const following = new AbortController();
			const logs = images
				.followBuildLogs(image.id, { onLogs, signal: following.signal, timeoutSeconds: BUILD_TIMEOUT_SECONDS })
				.catch(() => {});
			let done: DaytonaImage;
			try {
				done = await settled(image);
			} catch (error) {
				following.abort();
				await images.delete(image.id).catch(() => {});
				throw error;
			}
			if (done.status === "ready") {
				following.abort();
				return name;
			}
			// A failed build: its log runs to the end.
			await logs;
			await images.delete(image.id).catch(() => {});
			const message = `Daytona image ${name} ${done.status}: ${done.error ?? ""}`;
			const output = tail.join("\n");
			const platform = /no match for platform/i.test(`${message}\n${output}`)
				? `\nDaytona Sandboxes run on linux/${ARCH}: the environment's base image has no ${ARCH} variant.`
				: "";
			throw new Error(`${message}\n${output}${platform}`);
		},

		async create(image, idleStopMinutes) {
			const policy = lifecyclePolicy(idleStopMinutes);
			const client = await daytona();
			// An image boots only in the region it was built in.
			const { region } = await retryDropped(`reading image ${image}`, () => client.images.get(image));
			const sandbox = await client.create(image, {
				labels: allLabels,
				region,
				cpuArch: ARCH,
				// Commands run as root, like the docker adapters, whatever the image's USER.
				user: "root",
				// Stop and start need a persistent Sandbox.
				persistent: true,
				lifecyclePolicy: policy,
			});
			try {
				await check(sandbox, `mkdir -p ${WORKSPACE}`, [], "setup");
				await dockerReady(sandbox);
			} catch (error) {
				await sandbox.delete().catch(() => {});
				throw error;
			}
			return sandbox.id;
		},

		async stop(id) {
			await (await get(id)).stop();
		},

		async resume(id) {
			await start(await get(id));
		},

		keepAlive(id, warn, idleStopMinutes) {
			const policy = lifecyclePolicy(idleStopMinutes);
			const period = (policy.idleExpirySeconds / BEATS_PER_IDLE_INTERVAL) * 1000;
			let released = false;
			let sandbox: DaytonaSandbox | undefined;
			let timer: NodeJS.Timeout | undefined;
			// The next beat is scheduled only once this one settles, so a slow one is never overlapped.
			const beat = async () => {
				try {
					sandbox ??= await get(id);
					if (released) return;
					// Re-anchors the wall clock, and gives a Sandbox created with an older policy the current one.
					await sandbox.updateLifecyclePolicy(policy);
					if (released) return;
					await sandbox.resetIdleTimer();
				} catch (error) {
					// The handle may be stale: the next beat looks the Sandbox up again.
					sandbox = undefined;
					if (!released) warn(`pi-sbx · Daytona heartbeat failed, retrying in ${period / 1000}s: ${(error as Error).message}`);
				}
				if (released) return;
				timer = setTimeout(beat, period);
				timer.unref();
			};
			void beat();
			return () => {
				released = true;
				clearTimeout(timer);
			};
		},

		async destroy(id) {
			await (await get(id)).delete();
			destroyed.add(id);
		},

		async exec(id, command, { cwd, env = {}, signal, onData }) {
			signal?.throwIfAborted();
			const sandbox = await running(id);
			// The abort may have come during the lookup; once the command starts, the listener below covers it.
			signal?.throwIfAborted();
			const pidFile = `/tmp/pi-sbx-exec-${randomUUID()}.pid`;
			// The SDK's abort only ends the request; the command goes on, so kill its process group.
			const onAbort = () => void check(sandbox, EXEC_KILL, [pidFile], "kill").catch(() => {});
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				// Env goes as the SDK's per-command env, never into the command text.
				// shortcut: output arrives once at the end (run does not stream); use process.start + streamLogs if streaming matters.
				const { exitCode, reason, output } = await sandbox.process.run(
					`bash -c ${quote(EXEC_JOB)} bash ${quote(pidFile)} ${quote(command)} ${quote(EXEC_WRAPPER)} 2>/dev/null`,
					{ cwd, env, signal },
				);
				if (exitCode === undefined) throw new Error(`command in Daytona Sandbox ${id} ended without an exit code (${reason})`);
				if (output) onData?.(Buffer.from(output));
				return { exitCode };
			} catch (error) {
				signal?.throwIfAborted();
				throw error;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		},

		async send(id, tar, destination) {
			// Read before any await: Node discards the unread stdout of a child that exits (a host tar whose archive fits
			// in the pipe), so a small upload arrived empty. Written to the end of the stream, even past tar's
			// end-of-archive marker.
			const dir = mkdtempSync(join(tmpdir(), "pi-sbx-daytona-send-"));
			const local = join(dir, "send.tar");
			const written = pipeline(tar, createWriteStream(local));
			written.catch(() => {}); // awaited below unless the lookup fails first
			const archive = `/tmp/pi-sbx-send-${randomUUID()}.tar`;
			try {
				const sandbox = await running(id);
				await written;
				// The toolbox has stored an empty archive for an upload sent while many run at once (the skills mirrored at
				// startup): the bytes that landed are compared, and an upload that lost them is sent again.
				const size = (await stat(local)).size;
				for (let attempt = 1; ; attempt++) {
					await sandbox.fs.uploadFile(local, archive);
					const landed = await fileSize(sandbox, archive);
					if (landed === size) break;
					if (attempt === UPLOAD_ATTEMPTS) throw new Error(`${archive} kept ${landed ?? "no bytes"} of ${size}`);
				}
				await check(sandbox, 'mkdir -p "$1" && tar -x -C "$1" -f "$2"; s=$?; rm -f "$2"; exit $s', [destination, archive], "tar -x");
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},

		async receive(id, source) {
			const sandbox = await running(id);
			const archive = `/tmp/pi-sbx-receive-${randomUUID()}.tar`;
			await check(
				sandbox,
				'cd "$(dirname "$1")" && tar -c -f "$2" -- "$(basename "$1")" || { s=$?; rm -f "$2"; exit $s; }',
				[source, archive],
				"tar -c",
			);
			const dir = await mkdtemp(join(tmpdir(), "pi-sbx-daytona-receive-"));
			try {
				await sandbox.fs.downloadFile(archive, join(dir, "receive.tar"));
			} catch (error) {
				await rm(dir, { recursive: true, force: true });
				throw error;
			} finally {
				check(sandbox, 'rm -f "$1"', [archive], "rm").catch(() => {});
			}
			const stream = createReadStream(join(dir, "receive.tar"));
			stream.once("close", () => void rm(dir, { recursive: true, force: true }));
			return stream;
		},

		async costEstimate(id) {
			const url = `${SPENDING_API_URL}/sandboxes/${encodeURIComponent(id)}/lifetime`;
			const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey()}` }, signal: AbortSignal.timeout(60_000) });
			if (response.status === 403) {
				throw new CostEstimateNotPermittedError("read:spending", "the Daytona API key needs the read:spending scope (create a key that has it)");
			}
			// Not known until its first usage window is exported.
			if (response.status === 404) return undefined;
			if (!response.ok) throw new Error(`Daytona spending API: HTTP ${response.status} ${await response.text()}`);
			const { list_cents } = (await response.json()) as { list_cents?: { total?: number } };
			return list_cents?.total === undefined ? undefined : list_cents.total / 100;
		},

		async list() {
			const sandboxes: SandboxInfo[] = [];
			for await (const sandbox of (await daytona()).searchIter({ labels: allLabels })) {
				// Search is eventually consistent: a Sandbox resumed a moment ago may still read stopped there, and prune
				// would delete it.
				try {
					await sandbox.refreshData();
				} catch (error) {
					if ((error as { statusCode?: number }).statusCode === 404) continue;
					throw error;
				}
				const state = sandbox.state ?? "";
				if (GONE_STATES.includes(state)) continue;
				sandboxes.push({ id: sandbox.id, state: STOPPED_STATES.includes(state) ? "stopped" : "running" });
			}
			return sandboxes;
		},

		async unusedImages(removing) {
			const used = await usedImages(new Set(removing));
			const unused: UnusedImage[] = [];
			for await (const image of (await daytona()).images.iter()) {
				if (isUnused(image, used)) unused.push({ ref: image.id, name: image.name!, builtAt: new Date(image.createdAt), bytes: image.bytes });
			}
			return unused;
		},

		async deleteImage(ref) {
			const { images } = await daytona();
			const status = (error: unknown) => (error as { statusCode?: number }).statusCode;
			const image = await retryDropped(`reading image ${ref}`, () => images.get(ref)).catch((error) => {
				if (status(error) === 404) return undefined;
				throw error;
			});
			if (!image) return "gone";
			// shortcut: a session between its ensureImage and its create, reusing an image older than IMAGE_SETTLE_MS, can
			// lose it here (its create fails, a retry builds it again); add a lock if that happens in practice.
			if (!isUnused(image, await usedImages(new Set()))) return "in use";
			try {
				await images.delete(image.id);
			} catch (error) {
				// A live Sandbox the search has not shown yet.
				if (status(error) === 409) return "in use";
				if (status(error) === 404) return "gone";
				throw error;
			}
			return "deleted";
		},
	};
}

/**
 * A read-only API call, sent again when the connection drops; one that keeps dropping says so. Never for calls that
 * change state. (The SDK's build wait retries on its own, within its deadline.)
 */
async function retryDropped<T>(what: string, call: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await call();
		} catch (error) {
			if (!dropped(error)) throw error;
			if (attempt === READ_ATTEMPTS) {
				throw new Error(`Daytona API: the connection dropped (${(error as Error).message}) while ${what}; try again`, { cause: error });
			}
			await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS * attempt));
		}
	}
}

/**
 * The SDK's ConnectionError, or fetch's TypeError over a socket or errno failure (`fetch failed`, a body `terminated`
 * mid-response); not a bad URL or a programming error.
 */
function dropped(error: unknown): boolean {
	if ((error as Error).name === "ConnectionError") return true;
	const code = (error as { cause?: { code?: unknown } }).cause?.code;
	return error instanceof TypeError && typeof code === "string" && /^(UND_ERR_|E[A-Z]+$)/.test(code);
}

/** Bytes `path` holds in the Sandbox, or undefined when it is not there. */
async function fileSize(sandbox: DaytonaSandbox, path: string): Promise<number | undefined> {
	const { exitCode, output } = await sandbox.process.run(`stat -c %s ${quote(path)}`, { cwd: "/" });
	return exitCode === 0 ? Number(output.trim()) : undefined;
}

/** Runs `script` with sh in the Sandbox (`args` as $1…); rejects with its output unless it exits with 0. */
async function check(sandbox: DaytonaSandbox, script: string, args: string[], what: string): Promise<void> {
	const command = [`sh -c ${quote(script)} sh`, ...args.map(quote)].join(" ");
	const { exitCode, output } = await sandbox.process.run(`${command} 2>&1`, { cwd: "/" });
	if (exitCode !== 0) throw new Error(`${what} in the Sandbox exited with ${exitCode}: ${output.trim()}`);
}

/** Starts a stopped Sandbox and waits for its dockerd. */
async function start(sandbox: DaytonaSandbox): Promise<void> {
	await sandbox.start();
	await dockerReady(sandbox);
}

/** Waits for the dockerd Daytona starts from the image; without one, the Contract check reports it with the others. */
async function dockerReady(sandbox: DaytonaSandbox): Promise<void> {
	try {
		await sandbox.docker.waitUntilReady();
	} catch (error) {
		if ((error as { status?: { state?: string } }).status?.state !== "not_present") throw error;
	}
}
