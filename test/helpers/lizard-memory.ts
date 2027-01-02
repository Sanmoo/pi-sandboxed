// An in-memory double of the Lizard API client, in which a Sandbox's runner is the real runner started as a local
// process (no Docker, no network). A Sandbox is a temporary directory standing in for the root filesystem the runner is
// chrooted in: its published port is a local proxy that, like Lizard's, lets through only requests carrying the
// Sandbox's access token, answers 404 while the Sandbox is paused and never forwards the request's close, and that maps
// the runner's paths (`cwd`, `path=`) into that directory. Commands still run on the host, so they must use paths
// relative to their cwd to stay inside it (as with the temp-dir adapter). The native exec runs nothing: it records the
// command, starts the runner for the adapter's START_RUNNER, and answers the build's polls with `build`'s outcome.
// A pause kills the runner (a resume boots fresh, ADR-0014). Every client call is recorded in `calls`.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import http, { type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { after } from "node:test";
import { RUNNER_SOURCE } from "../../src/adapters/lambda-microvm.ts";
import { BUILD_EXIT, BUILD_LOG, DISK_USAGE, START_RUNNER } from "../../src/adapters/lizard.ts";
import { type LizardClient, LizardApiError, type LizardSnapshot } from "../../src/adapters/lizard-api.ts";
import { tempDir } from "./temp.ts";

export interface MemorySandbox {
	id: string;
	status: string;
	input: Parameters<LizardClient["createSandbox"]>[0];
	/** Host directory standing in for the root filesystem the runner is chrooted in. */
	root: string;
	accessToken: string;
	/** Native exec commands, in order. */
	execs: (string | string[])[];
	runner?: ChildProcess;
	runnerPort?: number;
	proxy?: Server;
	proxyPort?: number;
	/** Requests that reached the proxy, as `METHOD /path`. */
	requests: string[];
}

const freePort = async () => {
	const server = createNetServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	server.close();
	return port;
};

const everyDouble: { shutdown(): void }[] = [];
after(() => everyDouble.forEach((d) => d.shutdown()));

/** `user`: the image's USER, which the adapter's launcher hands the runner. */
export function lizardMemoryDouble({ build = { exit: 0, log: "step 1/2\nstep 2/2\n" }, user = "" }: { build?: { exit: number; log: string }; user?: string } = {}) {
	const sandboxes = new Map<string, MemorySandbox>();
	const snapshots = new Map<string, LizardSnapshot>();
	const calls: [method: string, input: unknown][] = [];
	/** Tests set it to make the next calls of `method` fail with `error`. */
	const refusals = new Map<string, LizardApiError>();
	/** What Lizard reports, set by tests: the price of a running Sandbox, and the disk its root uses, in KiB. */
	const reported: { pricePerHour: number | null; diskKiB: number } = { pricePerHour: 0.0162, diskKiB: 0 };
	let next = 0;

	const sandbox = (id: string) => {
		const found = sandboxes.get(id);
		if (!found || found.status === "deleted") throw new LizardApiError(404, { error: "Sandbox not found" }, `Sandbox ${id} not found`);
		return found;
	};
	const running = (id: string) => {
		const found = sandbox(id);
		if (found.status !== "running") throw new LizardApiError(409, { error: `Sandbox is ${found.status}` }, `Sandbox ${id} is ${found.status}`);
		return found;
	};
	const stopRunner = (found: MemorySandbox) => {
		try {
			process.kill(-found.runner!.pid!, "SIGKILL"); // it leads its own process group, with its forked server
		} catch {}
		found.runner = undefined;
	};
	const startRunner = async (found: MemorySandbox) => {
		found.runnerPort = await freePort();
		found.runner = spawn("python3", ["-I", RUNNER_SOURCE], {
			env: { PATH: process.env.PATH, PI_SBX_RUNNER_PORT: String(found.runnerPort), PI_SBX_RUNNER_HOOKS_PORT: String(await freePort()), PI_SBX_RUNNER_USER: user },
			stdio: ["ignore", "inherit", "inherit"],
			detached: true,
		});
	};
	const startProxy = async (found: MemorySandbox) => {
		const inside = (path: string) => join(found.root, path);
		found.proxy = http.createServer(async (req, res) => {
			const url = new URL(req.url!, "http://proxy");
			found.requests.push(`${req.method} ${url.pathname}`);
			if (req.headers["x-lizard-access-token"] !== found.accessToken) return void res.writeHead(401).end("unauthorized\n");
			if (found.status !== "running") return void res.writeHead(404).end("not found\n");
			const path = url.searchParams.get("path");
			if (path !== null) url.searchParams.set("path", inside(path));
			let body: Buffer | undefined;
			if (url.pathname === "/exec") {
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk);
				const request = JSON.parse(Buffer.concat(chunks).toString());
				body = Buffer.from(JSON.stringify({ ...request, cwd: inside(request.cwd) }));
			}
			const upstream = http.request({ host: "127.0.0.1", port: found.runnerPort, method: req.method, path: url.pathname + url.search, headers: body ? { "content-type": "application/json", "content-length": body.length } : { ...req.headers, host: "127.0.0.1" } });
			upstream.on("response", (up) => {
				res.writeHead(up.statusCode!, up.headers);
				up.pipe(res);
				// Lizard's proxy keeps the upstream open when the client goes (ADR-0014).
				res.on("close", () => up.resume());
			});
			upstream.on("error", (error) => res.headersSent ? res.destroy() : res.writeHead(502).end(`${error.message}\n`));
			if (body) upstream.end(body);
			else req.pipe(upstream);
		});
		found.proxy.listen(0, "127.0.0.1");
		await once(found.proxy, "listening");
		found.proxyPort = (found.proxy.address() as { port: number }).port;
	};

	const methods: LizardClient = {
		async listProjects() {
			return [{ id: "proj-1", name: "Project 1" }];
		},
		async createSandbox(input) {
			const id = `sbx-${++next}`;
			if (input.snapshotId && snapshots.get(input.snapshotId)?.status !== "ready") {
				throw new LizardApiError(404, { error: "Snapshot not found" }, `snapshot ${input.snapshotId} not found`);
			}
			const root = tempDir("lizard-sandbox");
			// The build creates the workspace in the root filesystem.
			if (input.snapshotId) mkdirSync(join(root, "workspace"));
			sandboxes.set(id, { id, status: "running", input, root, accessToken: `token-${id}`, execs: [], requests: [] });
			return { sandboxId: id };
		},
		async getSandbox(id) {
			const { status, input } = sandbox(id);
			return { sandboxId: id, status, region: input.region, size: input.size, pricePerHour: reported.pricePerHour, metadata: input.metadata };
		},
		async pauseSandbox(id) {
			const found = sandbox(id);
			stopRunner(found);
			found.status = "paused";
		},
		async resumeSandbox(id) {
			sandbox(id).status = "running";
		},
		async killSandbox(id) {
			const found = sandboxes.get(id);
			if (!found) return;
			stopRunner(found);
			found.proxy?.close();
			found.status = "deleted";
		},
		async setTimeout(id) {
			sandbox(id);
		},
		async exposePort(id) {
			const found = sandbox(id);
			if (!found.proxy) await startProxy(found);
			return { hostname: `http://127.0.0.1:${found.proxyPort}`, accessToken: found.accessToken };
		},
		async exec(id, cmd) {
			const found = running(id);
			found.execs.push(cmd);
			if (cmd === DISK_USAGE) return { stdout: `${reported.diskKiB}\n`, stderr: "", exitCode: 0 };
			if (cmd === START_RUNNER) {
				if (!found.runner) await startRunner(found);
			} else if (Array.isArray(cmd) && cmd[0] === "cat" && cmd[1] === BUILD_EXIT) {
				return { stdout: `${build.exit}\n`, stderr: "", exitCode: 0 };
			} else if (Array.isArray(cmd) && cmd[0] === "tail" && cmd[3] === BUILD_LOG) {
				return { stdout: Buffer.from(build.log).subarray(Number(cmd[2].slice(1)) - 1).toString(), stderr: "", exitCode: 0 };
			}
			return { stdout: "", stderr: "", exitCode: 0 };
		},
		async writeFile(id) {
			running(id);
		},
		async snapshot(id, name) {
			const { input } = running(id);
			const snapshot = { id: `snap-${++next}`, name, region: input.region, status: "ready", createdAt: Date.now(), error: null };
			snapshots.set(snapshot.id, snapshot);
			return snapshot;
		},
		async getSnapshot(snapshotId) {
			const found = snapshots.get(snapshotId);
			if (!found) throw new LizardApiError(404, { error: "Snapshot not found" }, `snapshot ${snapshotId} not found`);
			return found;
		},
		async listSnapshots() {
			return [...snapshots.values()];
		},
		async deleteSnapshot(snapshotId) {
			snapshots.delete(snapshotId);
		},
	};
	const client = Object.fromEntries(
		Object.entries(methods).map(([method, call]) => [
			method,
			async (...args: unknown[]) => {
				calls.push([method, args]);
				const refusal = refusals.get(method);
				if (refusal) throw refusal;
				return (call as (...args: unknown[]) => Promise<unknown>)(...args);
			},
		]),
	) as unknown as LizardClient;

	const double = {
		client,
		sandboxes,
		snapshots,
		calls,
		refusals,
		reported,
		hostPath: (id: string, path: string) => join(sandbox(id).root, path),
		/** Kills every runner and proxy left. */
		shutdown() {
			for (const found of sandboxes.values()) {
				stopRunner(found);
				found.proxy?.closeAllConnections();
				found.proxy?.close();
			}
		},
	};
	everyDouble.push(double);
	return double;
}
