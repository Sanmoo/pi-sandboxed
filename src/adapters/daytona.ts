// The `daytona` Sandbox adapter: a remote Sandbox from a snapshot built out of the Sandbox environment, operated through
// the Daytona SDK. The API key is read from the host's DAYTONA_API_KEY and only ever given to the SDK client.
//
// Portions derived from @daytona/pi (https://github.com/daytona/integrations), Copyright Daytona Platforms Inc.
// SPDX-License-Identifier: Apache-2.0. Modified for pi-sandboxed; see NOTICE.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { Image } from "@daytonaio/sdk";
import type { SandboxAdapter, SandboxInfo } from "../adapter.ts";
import { WORKSPACE } from "../sandbox.ts";
import { quote } from "../shell.ts";
import { ADAPTER_LABEL, DOCKERD_LOG, DOCKERD_READY, EXEC_WRAPPER } from "./docker.ts";

/** Snapshots are named `pi-sbx-<Environment key>`. */
export const SNAPSHOT_PREFIX = "pi-sbx-";
const NO_KEY =
	"DAYTONA_API_KEY is not set: the daytona adapter needs a Daytona API key in the host environment (it never enters the Sandbox)";
const BUILD_TAIL_LINES = 30;
/** Daytona runs commands as root whatever the image's USER (spike #3); a stale socket/pid from before a stop is removed. */
const DOCKERD_START = `if command -v dockerd >/dev/null 2>&1; then
rm -f /var/run/docker.sock /var/run/docker.pid
nohup $(command -v setsid) dockerd >${DOCKERD_LOG} 2>&1 </dev/null &
fi
${DOCKERD_READY}`;
/**
 * Runs docker.ts's wrapper ($3) as a bash background job, so it leads its own process group (`set -m`) and the pid it
 * records first thing lets an abort kill the whole group.
 */
const EXEC_JOB = 'set -m; sh -c "$3" sh "$1" "$2" 2>&1 & wait $!';
/** Waits briefly for the pid file, in case the abort came before the wrapper wrote it, then kills the group. */
const EXEC_KILL = 'i=0; while [ ! -s "$1" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done; kill -TERM -"$(cat "$1")"; rm -f "$1"';
/** Snapshot states of a build or pull still under way: waited for, not deleted. */
const SNAPSHOT_PENDING_STATES = ["pending", "building", "pulling", "snapshotting", "removing"];
const SNAPSHOT_POLL_MS = 1000;
/**
 * Daytona states in which a Sandbox is not running and can be resumed or pruned; `destroyed*` ones are gone. Any other
 * state, unknown ones included, counts as running, so prune leaves it alone.
 */
const STOPPED_STATES = ["stopped", "archived", "error", "build_failed"];
const GONE_STATES = ["destroyed", "destroying"];

/** The part of a Daytona Sandbox (`@daytonaio/sdk`) this adapter uses. */
interface DaytonaSandbox {
	id: string;
	state?: string;
	start(): Promise<void>;
	stop(): Promise<void>;
	delete(): Promise<void>;
	process: {
		executeCommand(command: string, cwd?: string, env?: Record<string, string>, timeout?: number): Promise<{ exitCode: number; result: string }>;
	};
	fs: {
		uploadFileStream(source: Readable, remotePath: string): Promise<void>;
		downloadFileStream(remotePath: string): Promise<Readable>;
	};
}

interface DaytonaClient {
	snapshot: {
		get(name: string): Promise<{ state?: string }>;
		create(params: { name: string; image: Image; entrypoint: string[] }, options: { onLogs: (chunk: string) => void }): Promise<unknown>;
		delete(name: string): Promise<void>;
	};
	create(params: { snapshot: string; labels: Record<string, string>; autoStopInterval: number }): Promise<DaytonaSandbox>;
	get(id: string): Promise<DaytonaSandbox>;
	list(query: { labels: Record<string, string> }): AsyncIterable<DaytonaSandbox>;
}

/** The part of `@daytonaio/sdk` this adapter uses (tests pass a double). */
export interface DaytonaSdk {
	Daytona: new (config: { apiKey: string }) => DaytonaClient;
	Image: { fromDockerfile(path: string, options: { strictContext: boolean }): Image };
}

export interface DaytonaAdapterOptions {
	/** Extra labels on every Sandbox; `list()` only returns Sandboxes carrying all of them (tests use this). */
	labels?: Record<string, string>;
	/** Defaults to `@daytonaio/sdk`, loaded on first use so other adapters never pay for it. */
	sdk?: DaytonaSdk;
}

export function createDaytonaAdapter({ labels = {}, sdk }: DaytonaAdapterOptions = {}): SandboxAdapter {
	const allLabels = { [ADAPTER_LABEL]: "daytona", ...labels };
	const loadSdk = async (): Promise<DaytonaSdk> => sdk ?? (await import("@daytonaio/sdk"));
	let client: Promise<DaytonaClient> | undefined;
	const daytona = async () => {
		const apiKey = process.env.DAYTONA_API_KEY;
		if (!apiKey) throw new Error(NO_KEY);
		// A failed start is forgotten, so the next call tries again.
		return (client ??= loadSdk()
			.then(({ Daytona }) => new Daytona({ apiKey }))
			.catch((error) => {
				client = undefined;
				throw error;
			}));
	};
	const get = async (id: string) => (await daytona()).get(id);
	const running = async (id: string) => {
		const sandbox = await get(id);
		if (sandbox.state !== "started") throw new Error(`Daytona Sandbox ${id} is ${sandbox.state}`);
		return sandbox;
	};

	return {
		name: "daytona",
		contract: ["dockerd"],

		async ensureImage(environment, key, log, { rebuild = false } = {}) {
			const client = await daytona();
			const name = `${SNAPSHOT_PREFIX}${key}`;
			const lookup = () =>
				client.snapshot.get(name).catch((error) => {
					if ((error as { statusCode?: number }).statusCode === 404) return undefined;
					throw error;
				});
			let existing = await lookup();
			if (!rebuild) {
				// Another session may be building the same snapshot.
				if (existing?.state && SNAPSHOT_PENDING_STATES.includes(existing.state)) log(`waiting for snapshot ${name} (${existing.state})`);
				while (existing?.state && SNAPSHOT_PENDING_STATES.includes(existing.state)) {
					await sleep(SNAPSHOT_POLL_MS);
					existing = await lookup();
				}
				if (existing?.state === "active") return name;
			}
			// A rebuild, or a snapshot in a failed (or otherwise unusable) state.
			if (existing) await client.snapshot.delete(name);
			log(`building snapshot ${name} from ${environment.dir}${rebuild ? " (rebuild)" : ""}`);
			// strictContext: the environment directory is the whole build context, as with docker build.
			const image = (await loadSdk()).Image.fromDockerfile(join(environment.dir, "Dockerfile"), { strictContext: true });
			const tail: string[] = [];
			const onLogs = (chunk: string) => {
				for (const line of chunk.split("\n")) {
					if (/^(#\d+ \[|Step \d+\/|Creat(ing|ed) snapshot)/.test(line)) log(line);
					tail.push(line);
					if (tail.length > BUILD_TAIL_LINES) tail.shift();
				}
			};
			try {
				// The snapshot's entrypoint replaces the image's, so any image stays up (spike #3).
				await client.snapshot.create({ name, image, entrypoint: ["sleep", "infinity"] }, { onLogs });
			} catch (error) {
				await client.snapshot.delete(name).catch(() => {});
				const message = error instanceof Error ? error.message : String(error);
				const output = tail.join("\n");
				const platform = /no match for platform/i.test(`${message}\n${output}`)
					? "\nDaytona Sandboxes run on linux/amd64: the environment's base image has no amd64 variant."
					: "";
				throw new Error(`${message}\n${output}${platform}`, { cause: error });
			}
			return name;
		},

		async create(image) {
			// Auto-stop off: the session stops its Sandbox on exit, and an idle stop would cut a live session off.
			const sandbox = await (await daytona()).create({ snapshot: image, labels: allLabels, autoStopInterval: 0 });
			try {
				await check(sandbox, `mkdir -p ${WORKSPACE}\n${DOCKERD_START}`, [], "setup");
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
			const sandbox = await get(id);
			await sandbox.start();
			await check(sandbox, DOCKERD_START, [], "dockerd");
		},

		async destroy(id) {
			await (await get(id)).delete();
		},

		async exec(id, command, { cwd, env = {}, signal, onData }) {
			signal?.throwIfAborted();
			const sandbox = await running(id);
			// The abort may have come during the lookup; once the command starts, the listener below covers it.
			signal?.throwIfAborted();
			const pidFile = `/tmp/pi-sbx-exec-${randomUUID()}.pid`;
			// Env goes as the SDK's per-command env, never into the command text; timeout 0: no server-side limit.
			// shortcut: output arrives once at the end (executeCommand does not stream); use session commands if streaming matters.
			const run = sandbox.process.executeCommand(
				`bash -c ${quote(EXEC_JOB)} bash ${quote(pidFile)} ${quote(command)} ${quote(EXEC_WRAPPER)} 2>/dev/null`,
				cwd,
				env,
				0,
			);
			let onAbort = () => {};
			const aborted = new Promise<never>((_, reject) => {
				onAbort = () => {
					sandbox.process.executeCommand(`sh -c ${quote(EXEC_KILL)} sh ${quote(pidFile)}`).catch(() => {});
					reject(signal?.reason);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
			});
			try {
				const { exitCode, result } = await Promise.race([run, aborted]);
				if (result) onData?.(Buffer.from(result));
				return { exitCode };
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		},

		async send(id, tar, destination) {
			const sandbox = await running(id);
			const archive = `/tmp/pi-sbx-send-${randomUUID()}.tar`;
			// The upload reads the stream to its end, even past tar's end-of-archive marker.
			await sandbox.fs.uploadFileStream(tar, archive);
			await check(sandbox, 'mkdir -p "$1" && tar -x -C "$1" -f "$2"; s=$?; rm -f "$2"; exit $s', [destination, archive], "tar -x");
		},

		async receive(id, source) {
			const sandbox = await running(id);
			const archive = `/tmp/pi-sbx-receive-${randomUUID()}.tar`;
			await check(
				sandbox,
				'cd "$(dirname "$1")" && tar -c -f "$2" "$(basename "$1")" || { s=$?; rm -f "$2"; exit $s; }',
				[source, archive],
				"tar -c",
			);
			const stream = await sandbox.fs.downloadFileStream(archive);
			stream.once("close", () => check(sandbox, 'rm -f "$1"', [archive], "rm").catch(() => {}));
			return stream;
		},

		async list() {
			const sandboxes: SandboxInfo[] = [];
			for await (const { id, state = "" } of (await daytona()).list({ labels: allLabels })) {
				if (GONE_STATES.includes(state)) continue;
				sandboxes.push({ id, state: STOPPED_STATES.includes(state) ? "stopped" : "running" });
			}
			return sandboxes;
		},
	};
}

/** Runs `script` with sh in the Sandbox (`args` as $1…); rejects with its output unless it exits with 0. */
async function check(sandbox: DaytonaSandbox, script: string, args: string[], what: string): Promise<void> {
	const command = [`sh -c ${quote(script)} sh`, ...args.map(quote)].join(" ");
	const { exitCode, result } = await sandbox.process.executeCommand(`${command} 2>&1`, "/", undefined, 0);
	if (exitCode !== 0) throw new Error(`${what} in the Sandbox exited with ${exitCode}: ${result.trim()}`);
}
