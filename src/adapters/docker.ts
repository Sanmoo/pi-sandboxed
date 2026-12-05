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
/** Records its pid (a process group leader under `docker exec`) so an abort can kill the whole group. */
const EXEC_WRAPPER = 'echo $$ > "$1"; bash -c "$2"; code=$?; rm -f "$1"; exit $code';
const BUILD_TAIL_LINES = 30;
const execFileAsync = promisify(execFile);

export interface DockerAdapterOptions {
	/** Adapter name, also the value of its label (docker-dind reuses this adapter). */
	name?: string;
	/** Extra labels on everything created; `list()` only returns containers carrying all of them (tests use this). */
	labels?: Record<string, string>;
	/** Tools the adapter needs in every Sandbox on top of the base Contract (docker-dind: `["dockerd"]`). */
	contract?: string[];
}

export function createDockerAdapter({ name = "docker", labels = {}, contract = [] }: DockerAdapterOptions = {}): SandboxAdapter {
	const allLabels = { [ADAPTER_LABEL]: name, ...labels };
	const labelArgs = Object.entries(allLabels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
	const labelFilters = Object.entries(allLabels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]);

	const requireRunning = async (id: string) => {
		if ((await docker(["inspect", "-f", "{{.State.Running}}", id])).trim() !== "true") {
			throw new Error(`container ${id} is not running`);
		}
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
			const id = await docker([
				"run", "--detach", ...labelArgs,
				"--user", "0", "--workdir", WORKSPACE, "--entrypoint", "sh",
				image, "-c", KEEPALIVE,
			]);
			return id.trim();
		},

		async stop(id) {
			await docker(["stop", id]);
		},

		async resume(id) {
			await docker(["start", id]);
		},

		async destroy(id) {
			await docker(["rm", "--force", id]);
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
