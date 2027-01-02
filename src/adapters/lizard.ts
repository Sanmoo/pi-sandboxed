// The `lizard` Sandbox adapter (ADR-0014): Lizard takes no custom image, so the image is a snapshot of a `base` build
// Sandbox that ran `docker build` and `docker export` of the Sandbox environment into ROOTFS. A Sandbox restores that
// snapshot, binds ROOTFS on itself, mounts /proc, /sys and /dev into it and starts the lambda-microvm Python runner (ADR-0009) in a
// mount namespace whose root it is, through the native exec. Every exec, send and receive then goes to that runner through the port Lizard
// publishes, which lets through only requests carrying the Sandbox's access token: the runner trusts what it lets
// through. The native exec serves only short calls: it kills a command at 600 s.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DEFAULT_LIZARD_SIZE, type SandboxAdapter, type SandboxInfo, type UnusedImage } from "../adapter.ts";
import { configDir, type LizardConfig, readConfig } from "../config.ts";
import { readEntries } from "../registry.ts";
import { ADAPTER_LABEL } from "./docker.ts";
import { frames, RUNNER_PORT, RUNNER_SOURCE } from "./lambda-microvm.ts";
import { createLizardClient, gone404, type LizardClient, LizardApiError, type LizardSandboxInfo } from "./lizard-api.ts";

const NAME = "lizard";
/** Where a snapshot holds the Sandbox environment's root filesystem, and what the runner has as its root. */
export const ROOTFS = "/img/rootfs";
/** The adapter's files in ROOTFS. */
const RUNNER_DIR = "/.pi-sbx-runner";
export const RUNNER_PATH = `${RUNNER_DIR}/runner.py`;
/** The image's ENV, which `docker export` drops (ADR-0014), as `docker inspect` gives it: a JSON list of `NAME=value`. */
const ENV_PATH = `${RUNNER_DIR}/env.json`;
/** The image's USER, as `docker inspect` gives it (empty without one); images built before have no such file. */
const USER_PATH = `${RUNNER_DIR}/user`;
/** The build's working directory in the build Sandbox, its output, and its exit code once it ends. */
const BUILD_DIR = "/tmp/pi-sbx-build";
export const BUILD_LOG = `${BUILD_DIR}/build.log`;
export const BUILD_EXIT = `${BUILD_DIR}/exit`;
/** Snapshots are named `pi-sbx-<Environment key>-<region>`, the hash shortened; the prefix marks the adapter's own. */
export const SNAPSHOT_PREFIX = "pi-sbx-";
const SNAPSHOT_HASH_CHARS = 24;
/** Metadata naming the snapshot a Sandbox was restored from (no API tells it; for prune's Unused images). */
export const SNAPSHOT_LABEL = "pi-sandboxed.snapshot";
/** Every Sandbox's deadline from its creation; Lizard deletes it then unless moved (the trial's maximum). */
export const LIFETIME_MS = 3_600_000;
/** How often keepAlive moves the deadline to now + LIFETIME_MS: a lost host leaves the Sandbox at most LIFETIME_MS. */
const KEEP_ALIVE_MS = 5 * 60_000;
/** The size of the build Sandbox: the trial's largest. A session's Sandbox takes its profile's size. */
export const BUILD_SIZE = "small";
/** The native exec's own limit for the short calls the adapter makes. */
const SHORT_CALL_MS = 120_000;
/** A Sandbox reaches its state in about 2 s, a snapshot in 26 to 81 s (spike #105); these bound a stuck one. */
const STATE_TIMEOUT_MS = 3 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 15 * 60_000;
/** The build runs detached and is polled, so the native exec's 600 s ceiling does not bound it. */
const BUILD_TIMEOUT_MS = 60 * 60_000;
const RUNNER_TIMEOUT_MS = 30_000;
const FAILED_STATES = ["failed", "stopped", "deleted", "killed"];
const FAILED_SNAPSHOT_STATES = ["failed", "paused", "suspended"];
/** A snapshot still being taken, by a session's ensureImage: not an Unused image yet. */
const TAKING_SNAPSHOT_STATES = ["building", "warming"];

/** Runs the image's build; logged to BUILD_LOG by the command that starts it, which writes BUILD_EXIT at the end. */
const BUILD_SCRIPT = `set -eu
set -o pipefail
docker build -t pi-sbx-build context
rm -rf ${ROOTFS}
mkdir -p ${ROOTFS}
cid=$(docker create pi-sbx-build)
docker export "$cid" | tar -x -C ${ROOTFS}
mkdir -p ${ROOTFS}${RUNNER_DIR} ${ROOTFS}/workspace ${ROOTFS}/proc ${ROOTFS}/sys ${ROOTFS}/dev ${ROOTFS}/etc
docker inspect -f '{{json .Config.Env}}' pi-sbx-build > ${ROOTFS}${ENV_PATH}
docker inspect -f '{{.Config.User}}' pi-sbx-build > ${ROOTFS}${USER_PATH}
cp runner.py ${ROOTFS}${RUNNER_PATH}
# Only the root filesystem goes into the snapshot.
docker rm "$cid" >/dev/null
docker rmi pi-sbx-build >/dev/null
docker builder prune -af >/dev/null
chroot ${ROOTFS} sh -c 'command -v python3' >/dev/null 2>&1 || { echo "the Sandbox environment does not meet the lizard Contract; missing: python3" >&2; exit 1; }
# Fails on a USER the image lacks, and gives it /workspace.
PI_SBX_RUNNER_USER="$(cat ${ROOTFS}${USER_PATH})" chroot ${ROOTFS} python3 ${RUNNER_PATH} --own /workspace
`;

/**
 * Started by python3 on the base template, in a mount namespace of its own: makes ROOTFS that namespace's root and runs
 * the runner with the image's ENV, read from its JSON so any value survives. pivot_root, not chroot: the kernel refuses
 * user namespaces to a chrooted process. python3 and libc are loaded before the change of root, and umount and rmdir are
 * system calls: after it, imports would find the base template's paths, and the image need not have `umount`. It is run
 * with execve because execvpe imports modules.
 */
const LAUNCHER = `import ctypes, json, os, subprocess, sys
root = sys.argv[1]
env = dict(entry.split("=", 1) for entry in json.load(open(root + "${ENV_PATH}")) or [])
if os.path.exists(root + "${USER_PATH}"):
    env["PI_SBX_RUNNER_USER"] = open(root + "${USER_PATH}").read().strip()
path = env.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
exe = next(d + "/python3" for d in path.split(":") if d.startswith("/") and os.access(root + d + "/python3", os.X_OK))
libc = ctypes.CDLL(None, use_errno=True)
subprocess.run(["mount", "--make-rprivate", "/"], check=True)
os.chdir(root)
os.makedirs(".old", exist_ok=True)
subprocess.run(["pivot_root", ".", ".old"], check=True)
os.chdir("/")
if libc.umount2(b"/.old", 2):  # MNT_DETACH
    raise OSError(ctypes.get_errno(), "umount2 /.old failed")
os.rmdir("/.old")
os.execve(exe, ["python3", "${RUNNER_PATH}"], env)`;

/**
 * Each create and each resume (a resume boots fresh: no mounts, no processes): mounts, DNS, and the runner, every file
 * descriptor redirected so the native exec does not wait for it. ROOTFS is bound on itself first, so it is a mount point
 * (pivot_root and bwrap need one) holding the mounts that follow.
 */
export const START_RUNNER = `R=${ROOTFS}
mountpoint -q $R || mount --bind $R $R
mountpoint -q $R/proc || mount -t proc proc $R/proc
mountpoint -q $R/sys || mount --rbind /sys $R/sys
mountpoint -q $R/dev || mount --rbind /dev $R/dev
rm -f $R/etc/resolv.conf && cp /etc/resolv.conf $R/etc/resolv.conf
setsid nohup unshare -m python3 -c '${LAUNCHER}' $R >/var/log/pi-sbx-runner.log 2>&1 </dev/null &`;

export interface LizardAdapterOptions {
	/** The user's config block, read on each use (it may not exist when the adapter is registered); defaults to the user config's. */
	config?: () => LizardConfig;
	/** Defaults to the API client authenticated by `LIZARD_API_KEY`. */
	client?: LizardClient;
	/** Prefix of snapshot names; tests give each run its own. */
	snapshotPrefix?: string;
	/** Interval of the waits for a state, the build and the runner; tests shorten it. */
	pollMs?: number;
	/** keepAlive's interval; tests shorten it. */
	keepAliveMs?: number;
	/** The clock of the Cost estimate's usage record; tests fake it. */
	now?: () => number;
}

/**
 * What the adapter saw of a Sandbox, for its Cost estimate: Lizard tells no running time nor disk use (ADR-0014).
 * Times are ms; `runningSince` is set while it runs, `pausedSince` and the disk it used at the pause while paused.
 */
interface Usage {
	runMs: number;
	runningSince?: number;
	diskByteMs: number;
	pausedSince?: number;
	diskBytes?: number;
}

/** Prints the KiB the Sandbox's disk uses: Lizard bills a paused Sandbox's used disk, measured at the pause. */
export const DISK_USAGE = "df -Pk / | awk 'NR == 2 { print $3 }'";
/** $0.14 per GB-month (of 30 days) of used disk, while paused (ADR-0014). */
const DISK_USD_PER_GB_MS = 0.14 / (30 * 24 * 3_600_000);

/** One file per Sandbox, read by any process that estimates its cost (a session, `pi-sbx prune`). */
const usageFile = (id: string) => join(configDir(), "lizard-usage", `${encodeURIComponent(id)}.json`);
function readUsage(id: string): Usage | undefined {
	try {
		return JSON.parse(readFileSync(usageFile(id), "utf8"));
	} catch {
		return undefined;
	}
}
function writeUsage(id: string, usage: Usage) {
	const target = usageFile(id);
	mkdirSync(join(target, ".."), { recursive: true });
	writeFileSync(`${target}.${process.pid}.tmp`, `${JSON.stringify(usage)}\n`);
	renameSync(`${target}.${process.pid}.tmp`, target);
}

/** The user config's `lizard` block; without it the adapter cannot run, and the error points to `pi-sbx lizard-setup`. */
export function lizardConfig(): LizardConfig {
	const config = readConfig().lizard;
	if (!config) throw new Error("the lizard adapter is not set up: run pi-sbx lizard-setup with LIZARD_API_KEY set");
	return config;
}

/** Where the Lizard API key can be kept instead of LIZARD_API_KEY (owner-only; `pi-sbx lizard-setup` can write it). */
export const lizardKeyFile = () => join(configDir(), "lizard-api-key");

/** LIZARD_API_KEY, else the key file's content; undefined when neither has one. */
export function readLizardApiKey(): string | undefined {
	const file = lizardKeyFile();
	return process.env.LIZARD_API_KEY || (existsSync(file) && readFileSync(file, "utf8").trim()) || undefined;
}

/** Whether a Lizard API key is available, for callers that skip the adapter without it. */
export const hasLizardApiKey = () => Boolean(readLizardApiKey());

/** The Lizard API key; without it the adapter cannot run, and the error points to `pi-sbx lizard-setup`. */
export function lizardApiKey(): string {
	const key = readLizardApiKey();
	if (!key)
		throw new Error(
			`the lizard adapter needs your Lizard API key in LIZARD_API_KEY or ${lizardKeyFile()}: set it and run pi-sbx lizard-setup`,
		);
	return key;
}

/** The build's context: the environment directory as `context/`, plus the runner and the build script. */
function buildContext(dir: string): Buffer {
	const staging = mkdtempSync(join(tmpdir(), "pi-sbx-lizard-"));
	try {
		cpSync(dir, join(staging, "context"), { recursive: true });
		writeFileSync(join(staging, "runner.py"), readFileSync(RUNNER_SOURCE));
		writeFileSync(join(staging, "build.sh"), BUILD_SCRIPT);
		// shortcut: the context goes as one base64 JSON write, which failed at 128 MB (ADR-0014); send it through a runner
		// on the build Sandbox if environments that large show up.
		return execFileSync("tar", ["-c", "-C", staging, "-f", "-", "."], { maxBuffer: 1 << 30 });
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** What a Lizard refusal means for the user, by its code; `during` is what was refused, at `size` when known. */
function explained(error: unknown, during: "build" | "create" | "resume", region: string, size?: string): unknown {
	if (!(error instanceof LizardApiError)) return error;
	const what = { build: "the image's build Sandbox", create: "the Sandbox", resume: "resuming the Sandbox" }[during];
	const why = (() => {
		switch (error.code) {
			case "TRIAL_SIZE_RUNNING":
				return during === "build"
					? "the trial runs one Small Sandbox at a time, and the build Sandbox needs that slot: stop or close the session using the other Small Sandbox, then try again"
					: "the trial runs one Small Sandbox at a time and another one is running: stop or close that session, then try again";
			case "TRIAL_SANDBOX_SIZE":
			case "SANDBOX_SIZE_NOT_ALLOWED":
				return `${size ? `size ${size}` : "the Sandbox's size"} is not allowed for your Lizard account${Array.isArray(error.body.allowedSizes) ? ` (allowed: ${error.body.allowedSizes.join(", ")})` : ""}: choose another "size" in the Sandbox profile`;
			case "TRIAL_SANDBOX_REGION":
				return `the trial runs only in US regions, not ${region}: set "region": "us-east-1" in the "lizard" block of ${join(configDir(), "config.json")}`;
			case "SNAPSHOT_SCOPE":
				return "the image's snapshot belongs to another project or region: rebuild it with pi-sbx --rebuild";
			case "SANDBOX_LIMIT_REACHED":
				return "your account's limit of running Sandboxes is reached: stop or close another session";
			case "SANDBOX_RATE_LIMITED":
				return "too many Sandboxes started recently (the trial allows 6 a minute): wait a minute and try again";
		}
		if (error.status === 402) return "your Lizard account has no trial or plan started: start one (lizard billing start)";
		if (error.status === 401) return "LIZARD_API_KEY was refused: check the key";
		return undefined;
	})();
	return why ? new Error(`Lizard refused ${what} (${error.code ?? `HTTP ${error.status}`}): ${why}`, { cause: error }) : error;
}

export function createLizardAdapter({ config = lizardConfig, client: injected, snapshotPrefix = SNAPSHOT_PREFIX, pollMs = 1000, keepAliveMs = KEEP_ALIVE_MS, now = Date.now }: LizardAdapterOptions = {}): SandboxAdapter {
	/** The config block and the client, checked on each use: both may be missing when the adapter is registered. */
	const settings = () => {
		const { projectId, region } = config();
		const key = lizardApiKey();
		return { projectId, region, client: injected ?? createLizardClient(key) };
	};
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	/** Sandboxes this adapter created in this process, listed even before the session registers them (ADR-0010). */
	const created = new Set<string>();

	/** The native exec of a short call; rejects unless it exits 0. */
	const shortCall = async (client: LizardClient, id: string, cmd: string | string[], workdir?: string) => {
		const { stdout, stderr, exitCode } = await client.exec(id, cmd, { workdir, timeoutMs: SHORT_CALL_MS });
		if (exitCode !== 0) throw new Error(`command in Lizard Sandbox ${id} exited with ${exitCode}: ${(stderr || stdout).trim()}`);
		return stdout;
	};
	/** Resolves once Sandbox `id` is `status` (the API has no wait). */
	const waitFor = async (client: LizardClient, id: string, status: "running" | "paused") => {
		const deadline = Date.now() + STATE_TIMEOUT_MS;
		for (;;) {
			const info = await client.getSandbox(id);
			if (info.status === status) return;
			if (FAILED_STATES.includes(info.status ?? "") || info.pauseError) {
				throw new Error(`Lizard Sandbox ${id} is ${info.status}${info.pauseError ? `: ${info.pauseError}` : ""}, not ${status}`);
			}
			if (Date.now() > deadline) throw new Error(`Lizard Sandbox ${id} was not ${status} within ${STATE_TIMEOUT_MS / 60_000} minutes (still ${info.status})`);
			await sleep(pollMs);
		}
	};

	/** The runner's published port and access token of each Sandbox; it survives a pause (ADR-0014). */
	const connections = new Map<string, Promise<{ base: string; token: string }>>();
	const connection = (id: string) => {
		let cached = connections.get(id);
		if (!cached) {
			const { client } = settings();
			// shortcut: publishing the port again (a new process, e.g. reattach or prune) is assumed to answer the same
			// hostname and token; spike #105 did not check it.
			cached = client.exposePort(id, RUNNER_PORT).then(({ hostname, accessToken }) => ({
				base: /^https?:\/\//.test(hostname) ? hostname : `https://${hostname}`,
				token: accessToken,
			}));
			connections.set(id, cached);
			// A failed lookup is forgotten, so the next request tries again.
			cached.catch(() => connections.delete(id));
		}
		return cached;
	};
	/**
	 * A request to the runner of Sandbox `id`; rejects unless it answers 2xx. node:http sets no timeout of its own, unlike
	 * fetch, whose 300 s ones would cut a silent command: Lizard's proxy holds the headers until the first body byte, and
	 * a command may print nothing for longer (ADR-0014).
	 */
	const runner = async (id: string, method: string, path: string, body?: string | Readable): Promise<IncomingMessage> => {
		const { base, token } = await connection(id);
		const url = new URL(path, base);
		const headers: Record<string, string> = { "X-Lizard-Access-Token": token };
		if (typeof body === "string") headers["Content-Type"] = "application/json";
		const request = (url.protocol === "https:" ? https : http).request(url, { method, headers });
		const response = new Promise<IncomingMessage>((resolve, reject) => {
			request.on("response", resolve);
			request.on("error", reject);
		});
		if (body === undefined || typeof body === "string") request.end(body);
		else pipeline(body, request).catch((error) => request.destroy(error));
		const res = await response;
		if (res.statusCode! < 200 || res.statusCode! >= 300) {
			let text = "";
			for await (const chunk of res) text += chunk;
			throw new Error(`lizard runner in Sandbox ${id} answered ${path.split("?")[0]} with HTTP ${res.statusCode}: ${text.trim()}`);
		}
		return res;
	};
	/** Mounts and starts the runner, then waits until it answers. */
	const startRunner = async (client: LizardClient, id: string) => {
		await shortCall(client, id, START_RUNNER);
		const deadline = Date.now() + RUNNER_TIMEOUT_MS;
		for (;;) {
			try {
				(await runner(id, "GET", "/health")).resume();
				return;
			} catch (error) {
				if (Date.now() > deadline) throw new Error(`the runner of Lizard Sandbox ${id} did not answer within ${RUNNER_TIMEOUT_MS / 1000}s (see /var/log/pi-sbx-runner.log there): ${(error as Error).message}`);
			}
			await sleep(Math.min(pollMs, 200));
		}
	};
	/** Runs the build script detached and polls it, logging its output, until it writes its exit code. */
	const build = async (client: LizardClient, id: string, log: (line: string) => void) => {
		await shortCall(client, id, `setsid nohup sh -c 'sh build.sh; echo $? > exit.tmp; mv exit.tmp exit' >build.log 2>&1 </dev/null &`, BUILD_DIR);
		const deadline = Date.now() + BUILD_TIMEOUT_MS;
		let offset = 0;
		let partial = "";
		let recent = "";
		for (;;) {
			// The exit code first: once it is there, the log read next is complete.
			const exit = await client.exec(id, ["cat", BUILD_EXIT], { timeoutMs: SHORT_CALL_MS });
			const { stdout } = await client.exec(id, ["tail", "-c", `+${offset + 1}`, BUILD_LOG], { timeoutMs: SHORT_CALL_MS });
			offset += Buffer.byteLength(stdout);
			recent = (recent + stdout).slice(-4000);
			const lines = (partial + stdout).split("\n");
			partial = lines.pop()!;
			for (const line of lines) if (line.trim()) log(line);
			if (exit.exitCode === 0) {
				if (partial.trim()) log(partial);
				const code = Number(exit.stdout.trim());
				if (code !== 0) throw new Error(`the lizard image build failed (exit ${code}):\n${recent.trim()}`);
				return;
			}
			if (Date.now() > deadline) throw new Error(`the lizard image build did not finish within ${BUILD_TIMEOUT_MS / 60_000} minutes`);
			await sleep(pollMs);
		}
	};
	const waitForSnapshot = async (client: LizardClient, snapshotId: string) => {
		const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
		for (;;) {
			const { status, error } = await client.getSnapshot(snapshotId);
			if (status === "ready") return;
			if (FAILED_SNAPSHOT_STATES.includes(status)) throw new Error(`Lizard snapshot ${snapshotId} is ${status}${error ? `: ${error}` : ""}`);
			if (Date.now() > deadline) throw new Error(`Lizard snapshot ${snapshotId} was not ready within ${SNAPSHOT_TIMEOUT_MS / 60_000} minutes (still ${status})`);
			await sleep(pollMs);
		}
	};

	/**
	 * The adapter's Sandboxes with their info: the API's list omits the metadata (spike #105), so the registry and this
	 * process name the candidates and getSandbox confirms them.
	 */
	const owned = async () => {
		const { client } = settings();
		const ids = new Set([...created, ...readEntries().filter((e) => e.adapter === NAME).map((e) => e.sandboxId)]);
		const sandboxes: { id: string; info: LizardSandboxInfo }[] = [];
		for (const id of ids) {
			const info = await client.getSandbox(id).catch(gone404);
			// A killed or expired Sandbox is gone: the next use creates a new one.
			if (!info || info.metadata?.[ADAPTER_LABEL] !== NAME || FAILED_STATES.includes(info.status ?? "")) continue;
			sandboxes.push({ id, info });
		}
		return sandboxes;
	};
	/**
	 * The snapshots the adapter's Sandboxes, running or paused, were restored from; those in `removing` count as gone.
	 * shortcut: only the Sandboxes `owned` knows (registry and this process) count, so a Sandbox of another machine does
	 * not keep its snapshot; list the project's Sandboxes with getSandbox each if several machines share a project.
	 */
	const snapshotsInUse = async (removing: string[]) =>
		new Set((await owned()).filter(({ id }) => !removing.includes(id)).map(({ info }) => info.metadata?.[SNAPSHOT_LABEL]));

	return {
		name: NAME,
		contract: ["python3"],

		async ensureImage(environment, key, log, { rebuild = false } = {}) {
			const { projectId, region, client } = settings();
			const name = `${snapshotPrefix}${key.replace(/^[0-9a-f]{64}/, (hash) => hash.slice(0, SNAPSHOT_HASH_CHARS))}-${region}`;
			if (!rebuild) {
				const ready = (await client.listSnapshots(projectId)).filter((s) => s.name === name && s.status === "ready").sort((a, b) => a.createdAt - b.createdAt);
				// shortcut: a snapshot another process is still taking is taken again instead of awaited (openSandbox shares
				// builds only within a process); wait for it if concurrent first sessions in separate processes become common.
				if (ready.length) return ready.at(-1)!.id;
			}

			log(`building snapshot ${name} from ${environment.dir}${rebuild ? " (rebuild)" : ""}`);
			const { sandboxId } = await client
				.createSandbox({ projectId, region, template: "base", size: BUILD_SIZE, timeoutMs: LIFETIME_MS, metadata: { [ADAPTER_LABEL]: NAME } })
				.catch((error) => Promise.reject(explained(error, "build", region, BUILD_SIZE)));
			try {
				await waitFor(client, sandboxId, "running");
				await client.writeFile(sandboxId, `${BUILD_DIR}/context.tar`, buildContext(environment.dir));
				await shortCall(client, sandboxId, ["tar", "-x", "-f", `${BUILD_DIR}/context.tar`, "-C", BUILD_DIR]);
				await build(client, sandboxId, log);
				log(`taking snapshot ${name}`);
				const snapshot = await client.snapshot(sandboxId, name);
				await waitForSnapshot(client, snapshot.id);
				return snapshot.id;
			} finally {
				await client.killSandbox(sandboxId).catch(() => {});
			}
		},

		async create(image, _idleStopMinutes, size = DEFAULT_LIZARD_SIZE) {
			const { projectId, region, client } = settings();
			const { sandboxId } = await client
				.createSandbox({
					projectId,
					region,
					template: "base",
					snapshotId: image,
					size,
					timeoutMs: LIFETIME_MS,
					// No idleTimeoutMs: absent means never idle-paused, and the create API takes no explicit "off" (the SDK sends only a positive one).
					metadata: { [ADAPTER_LABEL]: NAME, [SNAPSHOT_LABEL]: image },
				})
				.catch((error) => Promise.reject(explained(error, "create", region, size)));
			created.add(sandboxId);
			try {
				await waitFor(client, sandboxId, "running");
				writeUsage(sandboxId, { runMs: 0, runningSince: now(), diskByteMs: 0 });
				await startRunner(client, sandboxId);
			} catch (error) {
				await this.destroy(sandboxId).catch(() => {});
				throw error;
			}
			return sandboxId;
		},

		async stop(id) {
			const { client } = settings();
			// shortcut: a failed measure counts the pause's disk as free; the estimate is low then.
			const kib = Number(await shortCall(client, id, DISK_USAGE).catch(() => ""));
			await client.pauseSandbox(id);
			await waitFor(client, id, "paused");
			const usage = readUsage(id);
			if (usage?.runningSince === undefined) return;
			writeUsage(id, { runMs: usage.runMs + now() - usage.runningSince, diskByteMs: usage.diskByteMs, pausedSince: now(), diskBytes: Number.isFinite(kib) ? kib * 1024 : 0 });
		},

		async resume(id) {
			const { region, client } = settings();
			await client.resumeSandbox(id).catch((error) => Promise.reject(explained(error, "resume", region)));
			await waitFor(client, id, "running");
			const usage = readUsage(id);
			if (usage?.pausedSince !== undefined) {
				writeUsage(id, { runMs: usage.runMs, runningSince: now(), diskByteMs: usage.diskByteMs + (usage.diskBytes ?? 0) * (now() - usage.pausedSince) });
			}
			await startRunner(client, id);
		},

		// Lizard's own idle pause stays off (it paused during a silent command, ADR-0014): the session's Idle stop pauses
		// the Sandbox, and while the session holds it, its deadline moves so that a lost host leaves it for at most 1 h.
		keepAlive(id, warn) {
			let released = false;
			let timer: NodeJS.Timeout | undefined;
			// The next beat is scheduled only once this one settles, so a slow one is never overlapped.
			const beat = async () => {
				try {
					await settings().client.setTimeout(id, LIFETIME_MS);
				} catch (error) {
					// The trial caps a Sandbox's life at 1 h: past it the deadline cannot move, and the Sandbox ends then.
					if (error instanceof LizardApiError && error.code === "TRIAL_SANDBOX_LIFETIME") return;
					if (!released) warn(`pi-sbx · keepAlive of Lizard Sandbox ${id} failed, retrying in ${keepAliveMs / 1000}s: ${(error as Error).message}`);
				}
				if (released) return;
				timer = setTimeout(beat, keepAliveMs);
				timer.unref();
			};
			void beat();
			return () => {
				released = true;
				clearTimeout(timer);
			};
		},

		async destroy(id) {
			const { client } = settings();
			connections.delete(id);
			created.delete(id);
			await client.killSandbox(id);
			rmSync(usageFile(id), { force: true });
		},

		async exec(id, command, { cwd, env = {}, signal, onData }) {
			signal?.throwIfAborted();
			const response = await runner(id, "POST", "/exec", JSON.stringify({ command, env, cwd }));
			// Lizard's proxy does not forward the request's close: aborting kills the command through the runner (ADR-0014).
			let execId: string | undefined;
			let killing: Promise<void> | undefined;
			const abort = () => {
				if (!execId) return; // the `p` frame comes first: it aborts then
				killing ??= runner(id, "POST", `/kill?id=${execId}`).then((r) => void r.resume(), () => {});
				response.destroy();
			};
			signal?.addEventListener("abort", abort, { once: true });
			try {
				let exitCode: number | null | undefined;
				for await (const [kind, payload] of frames(response)) {
					if (kind === "p") {
						execId = (JSON.parse(payload.toString()) as { id: string }).id;
						if (signal?.aborted) abort();
					} else if (kind === "o") onData?.(payload);
					else if (kind === "x") exitCode = JSON.parse(payload.toString()) as number | null;
				}
				// A stream cut short (a paused Sandbox, a lost connection) is not a result.
				if (exitCode === undefined) throw new Error(`command in Lizard Sandbox ${id} ended without an exit code`);
				return { exitCode };
			} catch (error) {
				if (signal?.aborted) {
					await killing;
					signal.throwIfAborted();
				}
				throw error;
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		},

		async send(id, tar, destination) {
			(await runner(id, "POST", `/send?path=${encodeURIComponent(destination)}`, tar)).resume();
		},

		async receive(id, source) {
			return runner(id, "GET", `/receive?path=${encodeURIComponent(source)}`);
		},

		async costEstimate(id) {
			const usage = readUsage(id);
			// A Sandbox this machine did not create has no record.
			if (!usage) return undefined;
			const info = await settings().client.getSandbox(id).catch(gone404);
			// Usage-billed Sandboxes have no flat price.
			if (!info || info.pricePerHour == null) return undefined;
			const runMs = usage.runMs + (usage.runningSince === undefined ? 0 : now() - usage.runningSince);
			const diskByteMs = usage.diskByteMs + (usage.pausedSince === undefined ? 0 : (usage.diskBytes ?? 0) * (now() - usage.pausedSince));
			return (runMs / 3_600_000) * info.pricePerHour + (diskByteMs / 1e9) * DISK_USD_PER_GB_MS;
		},

		async list(): Promise<SandboxInfo[]> {
			return (await owned()).map(({ id, info }) => ({ id, state: info.status === "paused" ? "stopped" : "running" }));
		},

		// Snapshots are billed per GB-month; the API tells no size, so an Unused image shows none.
		async unusedImages(removing) {
			const { projectId, client } = settings();
			const used = await snapshotsInUse(removing);
			return (await client.listSnapshots(projectId))
				.filter((s) => s.name.startsWith(snapshotPrefix) && !TAKING_SNAPSHOT_STATES.includes(s.status) && !used.has(s.id))
				.map((s): UnusedImage => ({ ref: s.id, name: s.name, builtAt: new Date(s.createdAt) }));
		},

		async deleteImage(ref) {
			const { client } = settings();
			const snapshot = await client.getSnapshot(ref).catch(gone404);
			if (!snapshot) return "gone";
			// shortcut: a session between its ensureImage and its create uses a snapshot no Sandbox shows yet, so it can
			// lose it in this window (its create fails until a retry builds it again); add a lock if that happens in practice.
			if ((await snapshotsInUse([])).has(ref)) return "in use";
			await client.deleteSnapshot(ref);
			return "deleted";
		},
	};
}
