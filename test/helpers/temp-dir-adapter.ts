// Test double of the Sandbox adapter: each Sandbox is a temporary directory standing in for its `/`.
// Commands run on the host with bash, so they must use paths relative to their cwd to stay inside it.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SandboxAdapter, SandboxState } from "../../src/adapter.ts";
import { tempDir } from "./temp.ts";

export interface TempDirAdapter extends SandboxAdapter {
	/** Host directory standing in for the Sandbox's `/`. */
	readonly root: string;
	/** Host path of `path` inside Sandbox `id`. */
	hostPath(id: string, path: string): string;
	/** Images "built" by ensureImage, in call order (a rebuild appears again). */
	readonly images: string[];
	/** Sandboxes currently kept alive, once per keepAlive not yet released. */
	readonly kept: string[];
	/** The `idleStopMinutes` each create and keepAlive received, in call order. */
	readonly idleStops: [string, number | undefined][];
}

export function createTempDirAdapter(name = "double"): TempDirAdapter {
	const root = tempDir("double");
	const sandboxes = new Map<string, SandboxState>();
	const images: string[] = [];
	const kept: string[] = [];
	const idleStops: [string, number | undefined][] = [];
	let next = 0;

	const hostPath = (id: string, path: string) => join(root, id, path);
	const requireRunning = (id: string) => {
		const state = sandboxes.get(id);
		if (state !== "running") throw new Error(`sandbox ${id} is ${state ?? "missing"}`);
	};
	const requireKnown = (id: string) => {
		if (!sandboxes.has(id)) throw new Error(`sandbox ${id} is missing`);
	};
	const waitExit = async (child: ReturnType<typeof spawn>, what: string) => {
		const [code] = await once(child, "close");
		if (code !== 0) throw new Error(`${what} exited with ${code}`);
	};

	return {
		name,
		root,
		hostPath,
		images,
		kept,
		idleStops,
		keepAlive(id, _warn, idleStopMinutes) {
			idleStops.push(["keepAlive", idleStopMinutes]);
			kept.push(id);
			return () => void kept.splice(kept.indexOf(id), 1);
		},
		async ensureImage(_environment, key, log, { rebuild = false } = {}) {
			const image = `${name}:${key}`;
			if (rebuild || !images.includes(image)) {
				log(`building ${image}`);
				images.push(image);
			}
			return image;
		},
		async create(_image, idleStopMinutes) {
			idleStops.push(["create", idleStopMinutes]);
			const id = `sbx-${++next}`;
			mkdirSync(hostPath(id, "workspace"), { recursive: true });
			sandboxes.set(id, "running");
			return id;
		},
		async stop(id) {
			requireKnown(id);
			sandboxes.set(id, "stopped");
		},
		async resume(id) {
			requireKnown(id);
			sandboxes.set(id, "running");
		},
		async destroy(id) {
			sandboxes.delete(id);
			rmSync(hostPath(id, ""), { recursive: true, force: true });
		},
		async exec(id, command, { cwd, env, signal, onData }) {
			requireRunning(id);
			const child = spawn("bash", ["-c", command], {
				cwd: hostPath(id, cwd),
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
				stdio: ["ignore", "pipe", "pipe"],
				signal,
			});
			child.stdout.on("data", (d: Buffer) => onData?.(d));
			child.stderr.on("data", (d: Buffer) => onData?.(d));
			const [code, exitSignal] = await once(child, "close"); // rejects with AbortError on abort
			return { exitCode: exitSignal ? null : (code as number) };
		},
		async send(id, tar: Readable, destination) {
			requireRunning(id);
			const dir = hostPath(id, destination);
			mkdirSync(dir, { recursive: true });
			// Drain stdin: tar stops at the end-of-archive marker, possibly before the stream ends.
			const child = spawn("sh", ["-c", 'tar -x -C "$1" -f - && cat >/dev/null', "sh", dir], {
				stdio: ["pipe", "ignore", "inherit"],
			});
			await Promise.all([pipeline(tar, child.stdin), waitExit(child, "tar -x")]);
		},
		async receive(id, source) {
			requireRunning(id);
			const path = hostPath(id, source);
			const child = spawn("tar", ["-c", "-C", dirname(path), "-f", "-", "--", basename(path)], {
				stdio: ["ignore", "pipe", "inherit"],
			});
			return child.stdout;
		},
		async list() {
			return [...sandboxes].map(([id, state]) => ({ id, state }));
		},
	};
}
