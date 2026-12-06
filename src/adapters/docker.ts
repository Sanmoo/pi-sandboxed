// The `docker` Sandbox adapter: an unprivileged container without the host's Docker socket, kept alive by
// its own entrypoint whatever the image declares; commands run with `docker exec -u 0`, files move as tar.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { SandboxAdapter, SandboxState } from "../adapter.ts";
import { WORKSPACE } from "../sandbox.ts";

/** Label on every container and image the adapter creates; its value is the adapter name. */
export const ADAPTER_LABEL = "pi-sandboxed.adapter";
/** Repository of built images, tagged with the Environment key. */
export const IMAGE_REPOSITORY = "pi-sbx";

/** PID 1 of every Sandbox: sleeps forever and exits at once on `docker stop`. */
const KEEPALIVE = 'trap "exit 0" TERM INT; while :; do sleep 86400 & wait $!; done';
export const DOCKERD_LOG = "/var/log/pi-sbx-dockerd.log";
/**
 * docker-dind's PID 1: also starts the image's dockerd (on create and on every resume) and stops it cleanly. Without
 * dockerd it only keeps alive, and the Contract check reports the missing tool with the others.
 */
const DOCKERD_KEEPALIVE = `d=
if command -v dockerd >/dev/null 2>&1; then rm -f /var/run/docker.sock; dockerd >${DOCKERD_LOG} 2>&1 & d=$!; fi
trap 'if [ -n "$d" ]; then kill -TERM $d; wait $d; fi; exit 0' TERM INT
while :; do sleep 86400 & wait $!; done`;
/** Waits until dockerd listens on its socket (PID 1 removed any stale one); fails with the end of its log. */
export const DOCKERD_READY = `command -v dockerd >/dev/null 2>&1 || exit 0
i=0; while [ $i -lt 600 ]; do [ -S /var/run/docker.sock ] && exit 0; sleep 0.1; i=$((i + 1)); done
echo "dockerd did not start within 60s:" >&2; tail -n 20 ${DOCKERD_LOG} >&2; exit 1`;
/** Records its pid (a process group leader under `docker exec`) so an abort can kill the whole group. */
export const EXEC_WRAPPER = 'echo $$ > "$1"; bash -c "$2"; code=$?; rm -f "$1"; exit $code';
const BUILD_TAIL_LINES = 30;
const execFileAsync = promisify(execFile);

export interface DockerAdapterOptions {
	/** Adapter name, also the value of its label (docker-dind reuses this adapter). */
	name?: string;
	/** Extra labels on everything created; `list()` only returns containers carrying all of them (tests use this). */
	labels?: Record<string, string>;
	/** Tools the adapter needs in every Sandbox on top of the base Contract (docker-dind: `["dockerd"]`). */
	contract?: string[];
	/** Privileged container whose image's dockerd is started after create and resume, with its data in a volume. */
	dockerd?: boolean;
}

/** The `docker-dind` adapter: `docker` plus `--privileged` and the image's own dockerd, which its Contract requires. */
export function createDockerDindAdapter(options: DockerAdapterOptions = {}): SandboxAdapter {
	return createDockerAdapter({ ...options, name: "docker-dind", contract: ["dockerd"], dockerd: true });
}

export function createDockerAdapter({ name = "docker", labels = {}, contract = [], dockerd = false }: DockerAdapterOptions = {}): SandboxAdapter {
	const allLabels = { [ADAPTER_LABEL]: name, ...labels };
	const labelArgs = Object.entries(allLabels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
	const labelFilters = Object.entries(allLabels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]);

	const requireRunning = async (id: string) => {
		if ((await docker(["inspect", "-f", "{{.State.Running}}", id])).trim() !== "true") {
			throw new Error(`container ${id} is not running`);
		}
	};
	const dockerdReady = async (id: string) => {
		if (dockerd) await docker(["exec", "-u", "0", id, "sh", "-c", DOCKERD_READY]);
	};

	return {
		name,
		contract,

		async ensureImage(environment, key, log, { rebuild = false } = {}) {
			const image = `${IMAGE_REPOSITORY}:${key}`;
			const exists = !rebuild && (await docker(["image", "inspect", image]).then(() => true, () => false));
			if (exists) return image;
			log(`building ${image} from ${environment.dir}${rebuild ? " (rebuild)" : ""}`);
			// A rebuild pulls the base image again and reruns every step, so a newer image behind a tag is picked up.
			const fresh = rebuild ? ["--pull", "--no-cache"] : [];
			const build = spawn("docker", ["build", "--progress=plain", ...fresh, ...labelArgs, "-t", image, environment.dir], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			const tail: string[] = [];
			const onLine = (line: string) => {
				if (/^#\d+ \[/.test(line)) log(line); // build steps, e.g. "#5 [2/3] RUN apk add ..."
				tail.push(line);
				if (tail.length > BUILD_TAIL_LINES) tail.shift();
			};
			lines(build.stdout, onLine);
			lines(build.stderr, onLine);
			const [code] = await once(build, "close");
			if (code !== 0) throw new Error(`docker build exited with ${code}:\n${tail.join("\n")}`);
			return image;
		},

		async create(image) {
			// overlay2 cannot sit on the container's overlay root, so dockerd's data goes to an anonymous volume.
			const dind = dockerd ? ["--privileged", "--mount", "type=volume,dst=/var/lib/docker"] : [];
			const id = (await docker([
				"run", "--detach", ...labelArgs, ...dind,
				"--user", "0", "--workdir", WORKSPACE, "--entrypoint", "sh",
				image, "-c", dockerd ? DOCKERD_KEEPALIVE : KEEPALIVE,
			])).trim();
			await dockerdReady(id).catch(async (error) => {
				await docker(["rm", "--force", "--volumes", id]).catch(() => {});
				throw error;
			});
			return id;
		},

		async stop(id) {
			await docker(["stop", id]);
		},

		async resume(id) {
			await docker(["start", id]);
			await dockerdReady(id);
		},

		async destroy(id) {
			await docker(["rm", "--force", "--volumes", id]);
		},

		async exec(id, command, { cwd, env = {}, signal, onData }) {
			signal?.throwIfAborted();
			const pidFile = `/tmp/pi-sbx-exec-${randomUUID()}.pid`;
			// `-e NAME` takes the value from the docker client's env, keeping values out of argv.
			const envArgs = Object.keys(env).flatMap((k) => ["-e", k]);
			const child = spawn(
				"docker",
				["exec", "-u", "0", "-w", cwd, ...envArgs, id, "sh", "-c", EXEC_WRAPPER, "sh", pidFile, command],
				{ env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
			);
			child.stdout.on("data", (d: Buffer) => onData?.(d));
			child.stderr.on("data", (d: Buffer) => onData?.(d));
			// Killing the docker client leaves the command running in the container, so kill its process group there.
			// shortcut: an abort before the wrapper wrote its pid file leaves the command running; fine for timeouts/Esc.
			const onAbort = () => {
				spawn("docker", ["exec", "-u", "0", id, "sh", "-c", 'kill -TERM -"$(cat "$1")"; rm -f "$1"', "sh", pidFile], {
					stdio: "ignore",
				});
				child.kill();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const [code] = await once(child, "close");
				signal?.throwIfAborted();
				// docker exec also fails with a non-zero code when it cannot run the command at all.
				if (code !== 0) await requireRunning(id);
				return { exitCode: code };
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		},

		async send(id, tar: Readable, destination) {
			// `cat` drains stdin: tar stops at the end-of-archive marker, possibly before the stream ends.
			const child = spawn(
				"docker",
				["exec", "-i", "-u", "0", id, "sh", "-c", 'mkdir -p "$1" && tar -x -C "$1" -f - && cat >/dev/null', "sh", destination],
				{ stdio: ["pipe", "ignore", "pipe"] },
			);
			await Promise.all([pipeline(tar, child.stdin), succeeded(child, "tar -x")]);
		},

		async receive(id, source) {
			const child = spawn(
				"docker",
				["exec", "-u", "0", id, "sh", "-c", 'cd "$(dirname "$1")" && tar -c -f - "$(basename "$1")"', "sh", source],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			const out = new PassThrough();
			child.stdout.pipe(out, { end: false });
			succeeded(child, "tar -c").then(() => out.end(), (error) => out.destroy(error));
			return out;
		},

		async list() {
			const out = await docker(["ps", "--all", "--no-trunc", ...labelFilters, "--format", "{{.ID}} {{.State}}"]);
			return out
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [id, state] = line.split(" ");
					return { id, state: (state === "running" ? "running" : "stopped") as SandboxState };
				});
		},
	};
}

/** Runs a docker command to completion; rejects with its stderr. */
async function docker(args: string[]): Promise<string> {
	try {
		return (await execFileAsync("docker", args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new Error(`docker ${args[0]} failed${stderr ? `: ${stderr}` : ""}`, { cause: error });
	}
}

/** Resolves when the process exits with 0; otherwise rejects with its stderr. */
async function succeeded(child: ChildProcess, what: string): Promise<void> {
	let stderr = "";
	child.stderr?.on("data", (d: Buffer) => (stderr += d));
	const [code] = await once(child, "close");
	if (code !== 0) throw new Error(`${what} in the Sandbox exited with ${code}: ${stderr.trim()}`);
}

function lines(stream: Readable, onLine: (line: string) => void) {
	let rest = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		const parts = (rest + chunk).split("\n");
		rest = parts.pop()!;
		parts.forEach(onLine);
	});
	stream.on("end", () => rest && onLine(rest));
}
