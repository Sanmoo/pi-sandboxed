// The daytona adapter over a double of the Daytona SDK v2: image, region, labels, dockerd, credentials and refusal
// without a key.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { ImageBuilder } from "@daytona/sdk/v2";
import { CostEstimateNotPermittedError } from "../../src/adapter.ts";
import { createDaytonaAdapter, type DaytonaSdk } from "../../src/adapters/daytona.ts";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { tempDir } from "../helpers/temp.ts";

const KEY = "dtn_secret_key_for_tests";
// Never the user's own config file.
process.env.PI_SBX_CONFIG_DIR = tempDir("config");

interface FakeSandbox {
	id: string;
	state: string;
	labels: Record<string, string>;
}
interface FakeImage {
	id: string;
	name: string;
	status: string;
	region: string;
	error?: string;
}

/** As the SDK's errors: a status code and an API code. */
const apiError = (message: string, statusCode: number, code: string) => Object.assign(new Error(message), { statusCode, code });

/** The account's CPU catalog in spike #19: amd64 only in two leaf regions, arm64 in another one. */
const CATALOG = {
	arches: [
		{ id: "arm64", available: true, region_ids: ["us-east-iad-1"] },
		{ id: "amd64", available: true, region_ids: ["us-east-ash-1", "us-east-iad-2"] },
	],
	cpu_types: [],
	regions: [],
};

/**
 * A Daytona SDK v2 double: every call is recorded in `calls`; `images`/`sandboxes` hold what it "has". A build ends
 * `ready` unless `build.fails` (its output goes to the build log) or `build.hangs` (it stays `pending`).
 */
function sdkDouble({ build = {} }: { build?: { fails?: string; hangs?: boolean } } = {}) {
	const hooks: {
		imageGet?: (ref: string) => void;
		/** Runs before the CPU catalog answers (throws to fail the request). */
		catalog?: () => void;
		create?: () => void;
		get?: (id: string) => Promise<void> | void;
		construct?: () => void;
		run?: (command: string) => { exitCode?: number; output: string } | undefined;
		dockerState?: string;
		start?: () => Promise<void> | void;
		heartbeat?: () => Promise<void> | void;
		/** The state a `wait` settles a transitional Sandbox in. */
		settlesTo?: string;
		/** What `uploadFile` stores for the bytes it was given (an empty archive, say); the bytes themselves by default. */
		upload?: (data: Buffer) => Buffer | undefined;
	} = {};
	const calls: { method: string; args: unknown[] }[] = [];
	const record = (method: string, ...args: unknown[]) => calls.push({ method, args });
	const images = new Map<string, FakeImage>();
	const sandboxes = new Map<string, FakeSandbox>();
	const files = new Map<string, Buffer>();
	/** The build context as the SDK saw it, read while it existed. */
	const contexts: Record<string, string>[] = [];
	const catalogRequests: { url: string; authorization: string | null }[] = [];
	let catalog: unknown = CATALOG;
	let next = 0;
	const findImage = (ref: string) => [...images.values()].find((i) => i.id === ref || i.name === ref);

	const handle = (sb: FakeSandbox) => ({
		id: sb.id,
		get state() {
			return sb.state;
		},
		refreshData: async () => {
			record("refreshData", sb.id);
			if (!sandboxes.has(sb.id)) throw apiError(`sandbox ${sb.id} not found`, 404, "NOT_FOUND");
		},
		start: async () => {
			record("start", sb.id);
			await hooks.start?.();
			sb.state = "started";
		},
		wait: async (options: { until?: string[] }) => {
			record("wait", sb.id, options);
			sb.state = hooks.settlesTo ?? "stopped";
		},
		updateLifecyclePolicy: async (options: Record<string, unknown>) => {
			record("updateLifecyclePolicy", sb.id, options);
			await hooks.heartbeat?.();
			return {};
		},
		resetIdleTimer: async () => {
			record("resetIdleTimer", sb.id);
			await hooks.heartbeat?.();
			return {};
		},
		stop: async () => void (record("stop", sb.id), (sb.state = "stopped")),
		delete: async () => void (record("delete", sb.id), sandboxes.delete(sb.id)),
		docker: {
			waitUntilReady: async () => {
				record("docker.waitUntilReady", sb.id);
				const state = hooks.dockerState ?? "ready";
				if (state !== "ready") throw Object.assign(new Error(`Docker is ${state}`), { status: { state } });
				return { state };
			},
		},
		process: {
			run: async (command: string, options: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {}) => {
				options.signal?.throwIfAborted();
				record("run", sb.id, command, options);
				// `stat` answers from what the Sandbox holds, as the real one does.
				const stat = /^stat -c %s '([^']*)'$/.exec(command);
				const held = stat && files.get(stat[1]);
				const result = hooks.run?.(command) ?? (stat && (held ? { exitCode: 0, output: `${held.length}\n` } : { exitCode: 1, output: "" }));
				if (result && options.signal) {
					// A command that takes until it is aborted.
					await new Promise((_, reject) => options.signal!.addEventListener("abort", () => reject(new Error("REQUEST_CANCELLED"))));
				}
				return { exitCode: 0, output: "", ...result };
			},
		},
		fs: {
			uploadFile: async (local: string, remote: string) => {
				const data = readFileSync(local);
				files.set(remote, hooks.upload?.(data) ?? data);
				record("uploadFile", sb.id, remote, files.get(remote)!.toString("latin1"));
			},
			downloadFile: async (remote: string, local: string) => {
				record("downloadFile", sb.id, remote);
				writeFileSync(local, files.get(remote) ?? Buffer.alloc(0));
			},
		},
	});

	const client = {
		images: {
			get: async (ref: string, options?: { wait?: string; timeoutSeconds?: number }) => {
				record("images.get", ref, options);
				hooks.imageGet?.(ref);
				const image = findImage(ref);
				if (!image) throw apiError(`image ${ref} not found`, 404, "IMAGE_NOT_FOUND");
				if (options?.wait && ["pending", "building"].includes(image.status)) {
					throw apiError("image did not become ready before timeout", 408, "REQUEST_TIMEOUT");
				}
				return { ...image };
			},
			buildFromContext: async (context: string, options: { name: string; region?: string; cpuArch?: string }) => {
				contexts.push(Object.fromEntries(readdirSync(context).map((f) => [f, readFileSync(join(context, f), "utf8")])));
				record("images.buildFromContext", options);
				const image: FakeImage = {
					id: `img_${++next}`,
					name: options.name,
					region: options.region ?? "default",
					status: build.hangs ? "pending" : build.fails ? "failed" : "ready",
					...(build.fails && { error: "build failed: exit 1" }),
				};
				images.set(image.id, image);
				return { ...image };
			},
			followBuildLogs: async (id: string, options: { onLogs: (chunk: string) => void }) => {
				record("images.followBuildLogs", id);
				options.onLogs("#1 [internal] load build definition from Dockerfile\n#1 DONE 0.0s\n");
				if (build.fails) options.onLogs(`${build.fails}\n`);
				return {};
			},
			delete: async (id: string) => void (record("images.delete", id), images.delete(id)),
		},
		create: async (image: string, options: Record<string, unknown>) => {
			record("create", image, options);
			hooks.create?.();
			const sb = { id: `sbx_${++next}`, state: "started", labels: (options.labels as Record<string, string>) ?? {} };
			sandboxes.set(sb.id, sb);
			return handle(sb);
		},
		get: async (id: string) => {
			record("get", id);
			await hooks.get?.(id);
			const sb = sandboxes.get(id);
			if (!sb) throw apiError(`sandbox ${id} not found`, 404, "NOT_FOUND");
			return handle(sb);
		},
		searchIter: (options: { labels?: Record<string, string> }) => {
			record("searchIter", options);
			const all = [...sandboxes.values()].filter((sb) => Object.entries(options.labels ?? {}).every(([k, v]) => sb.labels[k] === v));
			return (async function* () {
				for (const sb of all) yield handle(sb);
			})();
		},
	};

	const sdk: DaytonaSdk = {
		Daytona: class {
			v2 = client;
			constructor(config: { apiKey: string }) {
				record("new Daytona", config);
				hooks.construct?.();
			}
		},
		DEFAULT_V2_API_URL: "https://api.daytona.test",
		ImageBuilder,
	} as unknown as DaytonaSdk;
	const fetch = (async (url: string, init?: RequestInit) => {
		catalogRequests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		hooks.catalog?.();
		return new Response(JSON.stringify(catalog), { status: 200 });
	}) as typeof globalThis.fetch;
	return {
		sdk,
		fetch,
		calls,
		hooks,
		images,
		sandboxes,
		contexts,
		catalogRequests,
		setCatalog: (value: unknown) => void (catalog = value),
		of: (method: string) => calls.filter((c) => c.method === method).map((c) => c.args),
	};
}
type Double = ReturnType<typeof sdkDouble>;
const adapterOf = (double: Double, labels?: Record<string, string>) => createDaytonaAdapter({ sdk: double.sdk, fetch: double.fetch, labels });

/** Runs `fn` with DAYTONA_API_KEY set to `value` (unset when undefined), restoring it afterwards. */
async function withKey<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
	const saved = process.env.DAYTONA_API_KEY;
	if (value === undefined) delete process.env.DAYTONA_API_KEY;
	else process.env.DAYTONA_API_KEY = value;
	try {
		return await fn();
	} finally {
		if (saved === undefined) delete process.env.DAYTONA_API_KEY;
		else process.env.DAYTONA_API_KEY = saved;
	}
}

/** Lets pending promise callbacks (a heartbeat's SDK calls) run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Runs `fn` with `config` as the pi-sbx config file. */
async function withConfig<T>(config: unknown, fn: () => Promise<T>): Promise<T> {
	const file = join(process.env.PI_SBX_CONFIG_DIR!, "config.json");
	writeFileSync(file, JSON.stringify(config));
	try {
		return await fn();
	} finally {
		rmSync(file);
	}
}

const DOCKERFILE = "FROM alpine:3.22\nCOPY extra.txt /extra.txt\n";
function environmentDir() {
	const dir = tempDir("daytona-env");
	writeFileSync(join(dir, "Dockerfile"), DOCKERFILE);
	writeFileSync(join(dir, "extra.txt"), "inside");
	return dir;
}
const env = { dir: environmentDir() };

test("daytona: Contract needs dockerd", () => {
	assert.deepEqual(adapterOf(sdkDouble()).contract, ["dockerd"]);
});

test("daytona: without an API key every operation fails naming DAYTONA_API_KEY, and the SDK is never used", async () => {
	const double = sdkDouble();
	const adapter = adapterOf(double);
	await withKey(undefined, async () => {
		await assert.rejects(adapter.ensureImage(env, "k", () => {}), /DAYTONA_API_KEY/);
		await assert.rejects(adapter.list(), /DAYTONA_API_KEY/);
		await assert.rejects(adapter.create("pi-sbx-k"), /DAYTONA_API_KEY/);
	});
	assert.deepEqual(double.calls, []);
	assert.deepEqual(double.catalogRequests, []);
});

test("daytona: without an API key the session does not open and says why", async () => {
	const double = sdkDouble();
	const h = await startSeam1({
		extensions: [createExtension({ daytona: adapterOf(double) })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "daytona", DAYTONA_API_KEY: undefined },
	});
	try {
		const errors = h.ui.notifications.filter((n) => n.type === "error").map((n) => n.message).join("\n");
		assert.match(errors, /DAYTONA_API_KEY/);
		assert.match(errors, /session does not open/);
		assert.equal(h.shutdowns(), 1);
		assert.deepEqual(double.calls, []);
	} finally {
		await h.dispose();
	}
});

test("daytona: the image is named by the Environment key, built from the environment dir only with `sleep infinity`, and reused", async () => {
	const double = sdkDouble();
	const adapter = adapterOf(double);
	const log: string[] = [];
	await withKey(KEY, async () => {
		assert.equal(await adapter.ensureImage(env, "abc123", (line) => log.push(line)), "pi-sbx-abc123");
		assert.deepEqual(double.of("new Daytona"), [[{ apiKey: KEY }]]);
		const [[options]] = double.of("images.buildFromContext") as [[Record<string, unknown>]];
		assert.equal(options.name, "pi-sbx-abc123");
		// The context is a copy of the environment directory, whose Dockerfile gets pi-sbx's entrypoint.
		assert.deepEqual(double.contexts, [{ Dockerfile: `${DOCKERFILE}ENTRYPOINT ["sleep", "infinity"]\n`, "extra.txt": "inside" }]);
		assert.ok(log.some((l) => l.startsWith("#1 [internal]")), "build steps are forwarded");

		assert.equal(await adapter.ensureImage(env, "abc123", () => {}), "pi-sbx-abc123");
		assert.equal(double.of("images.buildFromContext").length, 1, "an existing image is reused");

		await adapter.ensureImage(env, "abc123", () => {}, { rebuild: true });
		assert.deepEqual(double.of("images.delete"), [["img_1"]]);
		assert.equal(double.of("images.buildFromContext").length, 2, "--rebuild builds again");
	});
});

test("daytona: without DAYTONA_API_KEY the key is read from <config dir>/daytona-api-key", async () => {
	const double = sdkDouble();
	const file = join(process.env.PI_SBX_CONFIG_DIR!, "daytona-api-key");
	writeFileSync(file, `${KEY}\n`);
	try {
		await withKey(undefined, () => adapterOf(double).ensureImage(env, "k", () => {}));
		assert.equal(double.catalogRequests[0]?.authorization, `Bearer ${KEY}`);
	} finally {
		rmSync(file);
	}
});

test("daytona: the image is built for amd64 in a leaf region that serves amd64, read from the CPU catalog with the key", async () => {
	const double = sdkDouble();
	await withKey(KEY, async () => {
		await adapterOf(double).ensureImage(env, "k", () => {});
		const [[options]] = double.of("images.buildFromContext") as [[Record<string, unknown>]];
		assert.equal(options.region, "us-east-ash-1");
		assert.equal(options.cpuArch, "amd64");
		assert.deepEqual(double.catalogRequests, [{ url: "https://api.daytona.test/cpu-catalog", authorization: `Bearer ${KEY}` }]);

		const none = sdkDouble();
		none.setCatalog({ arches: [{ id: "arm64", available: true, region_ids: ["us-east-iad-1"] }], cpu_types: [], regions: [] });
		await assert.rejects(adapterOf(none).ensureImage(env, "k", () => {}), /no Daytona region.*amd64/);
		assert.deepEqual(none.of("images.buildFromContext"), []);
	});
});

test("daytona: a build that does not finish in time is a clear error and the stuck image is removed", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble({ build: { hangs: true } });
		await assert.rejects(adapterOf(double).ensureImage(env, "k", () => {}), /did not finish within \d+ minutes/);
		const [[, options]] = double.of("images.get").filter(([, o]) => o) as [[string, { timeoutSeconds: number }]];
		assert.ok(options.timeoutSeconds > 0, "pi-sbx bounds the wait itself");
		assert.deepEqual(double.of("images.delete"), [["img_1"]]);
	});
});

test("daytona: a failed build includes its output, removes the failed image, and explains amd64 for a platform mismatch", async () => {
	await withKey(KEY, async () => {
		const failing = sdkDouble({ build: { fails: "#5 ERROR: RUN exit 3: broken step" } });
		await assert.rejects(adapterOf(failing).ensureImage(env, "k", () => {}), /broken step/);
		assert.deepEqual(failing.of("images.delete"), [["img_1"]]);

		const arm = sdkDouble({ build: { fails: "error: no match for platform in manifest" } });
		await assert.rejects(adapterOf(arm).ensureImage(env, "k", () => {}), /amd64/);
	});
});

test("daytona: an image still building is waited for, not deleted; a failed one is deleted and rebuilt", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.images.set("img_9", { id: "img_9", name: "pi-sbx-k", status: "building", region: "us-east-ash-1" });
		double.hooks.imageGet = () => void (double.images.get("img_9")!.status = "ready");
		assert.equal(await adapterOf(double).ensureImage(env, "k", () => {}), "pi-sbx-k");
		assert.deepEqual(double.of("images.delete"), []);
		assert.deepEqual(double.of("images.buildFromContext"), []);

		const failed = sdkDouble();
		failed.images.set("img_9", { id: "img_9", name: "pi-sbx-k", status: "failed", region: "us-east-ash-1" });
		await adapterOf(failed).ensureImage(env, "k", () => {});
		assert.deepEqual(failed.of("images.delete"), [["img_9"]]);
		assert.equal(failed.of("images.buildFromContext").length, 1);
	});
});

test("daytona: an error looking up the image other than not-found is reported, not taken as a missing image", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.imageGet = () => {
			throw apiError("Unauthorized", 401, "UNAUTHORIZED");
		};
		await assert.rejects(adapterOf(double).ensureImage(env, "k", () => {}), /Unauthorized/);
		assert.deepEqual(double.of("images.buildFromContext"), []);
	});
});

/** As the SDK's `ConnectionError` for a socket reset mid-response. */
const dropped = () => Object.assign(new Error("aborted"), { name: "ConnectionError" });
/** As undici's fetch errors: `fetch failed` before the response, `terminated` while reading its body. */
const fetchError = (message: string, code = "UND_ERR_SOCKET") => new TypeError(message, { cause: Object.assign(new Error("other side closed"), { code }) });
/** Fails the first `times` calls with `error`. */
const failing = (times: number, error: () => Error) => () => {
	if (times-- > 0) throw error();
};

test("daytona: a dropped connection on a setup read is retried, and only on reads", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.imageGet = failing(1, dropped);
		double.hooks.catalog = failing(1, () => fetchError("fetch failed"));
		const adapter = adapterOf(double);
		assert.equal(await adapter.ensureImage(env, "k", () => {}), "pi-sbx-k");
		assert.equal(double.catalogRequests.length, 2);
		double.hooks.imageGet = failing(1, dropped);
		await adapter.create("pi-sbx-k");
		assert.equal(double.of("create").length, 1);

		double.hooks.create = failing(1, dropped);
		await assert.rejects(adapter.create("pi-sbx-k"), /^ConnectionError: aborted$/);
		assert.equal(double.of("create").length, 2, "a call that changes state is sent once");
	});
});

test("daytona: a connection that keeps dropping names the call that failed", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.imageGet = failing(Infinity, dropped);
		await assert.rejects(
			adapterOf(double).ensureImage(env, "k", () => {}),
			/^Error: Daytona API: the connection dropped \(aborted\) while reading image pi-sbx-k; try again$/,
		);
		assert.deepEqual(double.of("images.buildFromContext"), []);

		const catalog = sdkDouble();
		catalog.hooks.catalog = failing(Infinity, () => fetchError("terminated"));
		await assert.rejects(adapterOf(catalog).ensureImage(env, "k", () => {}), /connection dropped \(terminated\) while reading the CPU catalog/);

		// A bad DAYTONA_V2_API_URL is not a dropped connection: no retry, its own message.
		const url = sdkDouble();
		url.hooks.catalog = failing(Infinity, () => fetchError("Failed to parse URL", "ERR_INVALID_URL"));
		await assert.rejects(adapterOf(url).ensureImage(env, "k", () => {}), /^TypeError: Failed to parse URL$/);
		assert.equal(url.catalogRequests.length, 1);
	});
});

test("daytona: create runs as root in the image's region with labels and a wall-clock timeout, waits for dockerd (also on resume), and the key never reaches the Sandbox", async () => {
	const double = sdkDouble();
	const adapter = adapterOf(double, { run: "r1" });
	await withKey(KEY, async () => {
		const image = await adapter.ensureImage(env, "abc123", () => {});
		const id = await adapter.create(image);
		const [[ref, options]] = double.of("create") as [[string, Record<string, unknown>]];
		assert.equal(ref, "pi-sbx-abc123");
		assert.equal(options.region, "us-east-ash-1");
		assert.equal(options.cpuArch, "amd64");
		assert.equal(options.user, "root");
		assert.equal(options.persistent, true, "stop and start need a persistent Sandbox");
		assert.deepEqual(options.labels, { "pi-sandboxed.adapter": "daytona", run: "r1" });
		const lifecycle = options.lifecyclePolicy as Record<string, unknown>;
		assert.equal(lifecycle.idleExpirySeconds, 600, "idle stop after 10 minutes by default");
		assert.equal(lifecycle.onIdleTimeout, "stop");
		assert.ok((lifecycle.timeoutSeconds as number) > 600, "the wall clock is a backstop behind idle stop");
		assert.equal(lifecycle.onTimeout, "stop");
		assert.equal(double.of("docker.waitUntilReady").length, 1, "dockerd is ready after create");

		await adapter.exec(id, "echo hi", { cwd: "/workspace", env: { GH_TOKEN: "gh" } });
		await adapter.send(id, Readable.from([Buffer.from("tar bytes")]), "/workspace/in");
		await adapter.stop(id);
		await adapter.resume(id);
		assert.equal(double.of("docker.waitUntilReady").length, 2, "dockerd is ready again after resume");
		assert.deepEqual(await adapter.list(), [{ id, state: "running" }]);
		assert.deepEqual(double.of("searchIter"), [[{ labels: { "pi-sandboxed.adapter": "daytona", run: "r1" } }]]);

		const toSandbox = double.calls.filter((c) => c.method !== "new Daytona");
		assert.ok(!JSON.stringify(toSandbox).includes(KEY), JSON.stringify(toSandbox));
		assert.equal(options.env, undefined);
	});
});

test("daytona: an image without dockerd still creates the Sandbox (the Contract check reports it); other Docker failures do not", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const image = await adapter.ensureImage(env, "k", () => {});
		double.hooks.dockerState = "not_present";
		await adapter.create(image);
		double.hooks.dockerState = "failed";
		await assert.rejects(adapter.create(image), /Docker is failed/);
		assert.equal(double.sandboxes.size, 1, "the failed Sandbox is deleted");
	});
});

test("daytona: every command gets an explicit cwd; exec passes env to the SDK, not in the command", async () => {
	const double = sdkDouble();
	const adapter = adapterOf(double);
	await withKey(KEY, async () => {
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		double.hooks.run = (command) => (command.includes("echo hi") ? { exitCode: 3, output: "hi\n" } : undefined);
		const out: string[] = [];
		const result = await adapter.exec(id, "echo hi", { cwd: "/tmp", env: { A: "secret-a" }, onData: (d) => out.push(String(d)) });
		assert.deepEqual(result, { exitCode: 3 });
		assert.deepEqual(out, ["hi\n"]);
		const [, command, options] = double.of("run").find(([, c]) => String(c).includes("echo hi"))! as [string, string, Record<string, unknown>];
		assert.equal(options.cwd, "/tmp");
		assert.deepEqual(options.env, { A: "secret-a" });
		assert.ok(!command.includes("secret-a"));
		for (const [, , o] of double.of("run")) assert.ok((o as { cwd?: string }).cwd, "cwd is explicit");
	});
});

test("daytona: exec, send and receive on a stopped Sandbox start it again and wait for dockerd before running", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		for (const operation of [
			() => adapter.exec(id, "echo hi", { cwd: "/" }),
			() => adapter.send(id, Readable.from([Buffer.from("tar")]), "/workspace/in"),
			() => adapter.receive(id, "/workspace/in"),
		]) {
			// Idle stop happened while the session was open.
			double.sandboxes.get(id)!.state = "stopped";
			const before = double.calls.length;
			await operation();
			const order = double.calls.slice(before).map((c) => c.method).filter((m) => ["start", "docker.waitUntilReady", "run"].includes(m));
			assert.deepEqual(order.slice(0, 3), ["start", "docker.waitUntilReady", "run"], "resumed before anything runs");
			assert.equal(order.filter((m) => m === "start").length, 1);
		}
	});
});

test("daytona: a Sandbox in a transitional state is waited for, then started only if it settled stopped", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const methods = (from: number) =>
			double.calls.slice(from).map((c) => c.method).filter((m) => ["wait", "start", "run"].includes(m));

		double.sandboxes.get(id)!.state = "stopping";
		double.hooks.settlesTo = "stopped";
		let before = double.calls.length;
		await adapter.exec(id, "true", { cwd: "/" });
		assert.deepEqual(methods(before).slice(0, 3), ["wait", "start", "run"]);

		double.sandboxes.get(id)!.state = "starting";
		double.hooks.settlesTo = "started";
		before = double.calls.length;
		await adapter.exec(id, "true", { cwd: "/" });
		assert.deepEqual(methods(before).slice(0, 2), ["wait", "run"], "a start already under way is not repeated");
	});
});

test("daytona: concurrent operations on a stopped Sandbox share one resume", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		double.sandboxes.get(id)!.state = "stopped";
		const { promise: starting, resolve } = Promise.withResolvers<void>();
		double.hooks.start = () => starting;
		const operations = [
			adapter.exec(id, "true", { cwd: "/" }),
			adapter.send(id, Readable.from([Buffer.from("tar")]), "/workspace/in"),
			adapter.exec(id, "true", { cwd: "/" }),
		];
		await settle();
		resolve();
		await Promise.all(operations);
		assert.equal(double.of("start").length, 1);
	});
});

test("daytona: a stopped Sandbox that cannot be resumed fails the operation and runs nothing", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		await adapter.stop(id);
		double.hooks.start = () => {
			throw new Error("no capacity");
		};
		const before = double.of("run").length;
		await assert.rejects(adapter.exec(id, "true", { cwd: "/" }), /is stopped.*no capacity/);
		await assert.rejects(adapter.send(id, Readable.from([Buffer.from("tar")]), "/x"), /no capacity/);
		assert.equal(double.of("run").length, before);
	});
});

test("daytona: idle stop and the wall-clock backstop follow the idleStopMinutes it is given, not the config file", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const image = await adapter.ensureImage(env, "k", () => {});
		await withConfig({ idleStopMinutes: 30 }, () => adapter.create(image, 5));
		await withConfig({ idleStopMinutes: 30 }, () => adapter.create(image));
		const policies = double.of("create").map(([, o]) => (o as { lifecyclePolicy: { idleExpirySeconds: number; timeoutSeconds: number } }).lifecyclePolicy);
		assert.deepEqual(policies.map((p) => p.idleExpirySeconds), [300, 600], "the given minutes, else the default 10");
		assert.ok(policies.every((p) => p.timeoutSeconds > p.idleExpirySeconds));
	});
});

test("daytona: keepAlive re-arms idle stop and the wall clock at once and every fifth of the idle interval, until released", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const warnings: string[] = [];
		const release = adapter.keepAlive!(id, (message) => warnings.push(message));
		await settle();
		const [[, policy]] = double.of("create").map(([, o]) => [id, (o as { lifecyclePolicy: unknown }).lifecyclePolicy]);
		// The full policy, so a Sandbox created before idle stop existed (or with another interval) gets it too.
		assert.deepEqual(double.of("updateLifecyclePolicy"), [[id, policy]]);
		assert.deepEqual(double.of("resetIdleTimer"), [[id]]);

		t.mock.timers.tick(120_000 - 1);
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 1);
		t.mock.timers.tick(1);
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 2);
		assert.equal(double.of("updateLifecyclePolicy").length, 2, "every beat re-anchors the wall clock");

		release();
		t.mock.timers.tick(10 * 120_000);
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 2, "no beat after release");
		assert.deepEqual(warnings, []);
	});
});

test("daytona: keepAlive follows the idleStopMinutes it is given", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}), 5);
		const release = adapter.keepAlive!(id, () => {}, 5);
		await settle();
		const [[, policy]] = double.of("updateLifecyclePolicy") as [[string, { idleExpirySeconds: number }]];
		assert.equal(policy.idleExpirySeconds, 300);
		t.mock.timers.tick(60_000);
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 2, "a beat every fifth of 5 minutes");
		release();
	});
});

test("daytona: a failed heartbeat is a warning and the next one tries again", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		double.hooks.heartbeat = () => {
			throw new Error("network down");
		};
		const warnings: string[] = [];
		const release = adapter.keepAlive!(id, (message) => warnings.push(message));
		await settle();
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /network down/);

		double.hooks.heartbeat = undefined;
		t.mock.timers.tick(120_000);
		await settle();
		assert.equal(warnings.length, 1);
		assert.equal(double.of("resetIdleTimer").length, 1, "the next beat went through");
		release();
	});
});

test("daytona: a slow heartbeat is never overlapped by the next one", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const { promise: slow, resolve } = Promise.withResolvers<void>();
		double.hooks.heartbeat = () => slow;
		const release = adapter.keepAlive!(id, () => {});
		await settle();
		t.mock.timers.tick(10 * 120_000);
		await settle();
		assert.equal(double.of("updateLifecyclePolicy").length, 1, "no beat while one is in flight");

		double.hooks.heartbeat = undefined;
		resolve();
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 1);
		t.mock.timers.tick(120_000);
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 2, "the next beat comes a period after the slow one settled");
		release();
	});
});

test("daytona: a beat in flight at release does no more work and warns nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const { promise: slow, reject } = Promise.withResolvers<void>();
		double.hooks.heartbeat = () => slow;
		const warnings: string[] = [];
		const release = adapter.keepAlive!(id, (message) => warnings.push(message));
		await settle();
		release();
		reject(new Error("Sandbox is being stopped"));
		await settle();
		t.mock.timers.tick(10 * 120_000);
		await settle();
		assert.deepEqual(warnings, []);
		assert.equal(double.of("updateLifecyclePolicy").length, 1);

		// Nor does one released between its two calls.
		const { promise: slow2, resolve } = Promise.withResolvers<void>();
		double.hooks.heartbeat = () => slow2;
		const release2 = adapter.keepAlive!(id, () => assert.fail("no warning after release"));
		await settle();
		release2();
		resolve();
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 0);
	});
});

test("daytona: the heartbeat looks the Sandbox up once, and again only after a failed beat", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const release = adapter.keepAlive!(id, () => {});
		for (let i = 0; i < 3; i++) {
			await settle();
			t.mock.timers.tick(120_000);
		}
		await settle();
		assert.equal(double.of("resetIdleTimer").length, 4);
		assert.equal(double.of("get").length, 1);

		double.hooks.heartbeat = () => {
			throw new Error("stale");
		};
		t.mock.timers.tick(120_000);
		await settle();
		double.hooks.heartbeat = undefined;
		t.mock.timers.tick(120_000);
		await settle();
		assert.equal(double.of("get").length, 2, "a fresh handle after the failure");
		release();
	});
});

test("daytona: the heartbeat timer does not keep the process alive", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
		const before = timers();
		const release = adapter.keepAlive!(id, () => {});
		assert.equal(timers(), before);
		release();
	});
});

test("daytona: aborting exec rejects with the abort reason and kills the command's process group in the Sandbox", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		double.hooks.run = (command) => (command.includes("sleep 100") ? { output: "" } : undefined);
		const controller = new AbortController();
		const exec = adapter.exec(id, "sleep 100", { cwd: "/", signal: controller.signal });
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort(new Error("stop"));
		await assert.rejects(exec, /stop/);
		const kill = double.of("run").find(([, c]) => String(c).includes("kill -TERM -"));
		assert.ok(kill, "the process group is killed");
	});
});

test("daytona: an abort while the Sandbox is being looked up runs nothing", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const controller = new AbortController();
		double.hooks.get = () => controller.abort(new Error("stop"));
		const before = double.of("run").length;
		await assert.rejects(adapter.exec(id, "sleep 100", { cwd: "/", signal: controller.signal }), /stop/);
		assert.equal(double.of("run").length, before);
	});
});

test("daytona: send uploads the whole tar stream and extracts it; receive returns the archive the Sandbox made", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		await adapter.send(id, Readable.from([Buffer.from("tar "), Buffer.from("bytes")]), "/workspace/in");
		const [[, remote, content]] = double.of("uploadFile") as [[string, string, string]];
		assert.equal(content, "tar bytes");
		const extract = double.of("run").at(-1)!;
		assert.match(String(extract[1]), /tar -x/);
		assert.ok(String(extract[1]).includes(remote));

		const stream = await adapter.receive(id, "/workspace/in");
		const [[, archive]] = double.of("downloadFile") as [[string, string]];
		assert.ok(double.of("run").some(([, c]) => String(c).includes("tar -c") && String(c).includes(archive)));
		assert.equal(String(await buffer(stream)), "");
	});
});

test("daytona: send keeps a small archive from a host tar that exits while the Sandbox is looked up", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		const dir = tempDir("small-upload");
		writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n");
		// Long enough for tar to exit: Node then drains a child's stdout nobody reads yet.
		double.hooks.get = () => new Promise((resolve) => setTimeout(resolve, 200));
		const tar = spawn("tar", ["-c", "-C", dir, "-f", "-", "--", "Dockerfile"], { stdio: ["ignore", "pipe", "ignore"] });
		await adapter.send(id, tar.stdout, "/workspace/in");
		const [[, , content]] = double.of("uploadFile") as [[string, string, string]];
		assert.equal(content.length, 10240, "the whole archive was uploaded");
	});
});

test("daytona: an upload the toolbox stored empty is sent again, so the transfer still lands", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		let empty = 1;
		double.hooks.upload = (data) => (empty-- > 0 ? Buffer.alloc(0) : data);
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		await adapter.send(id, Readable.from([Buffer.from("tar bytes")]), "/workspace/in");
		const uploads = double.of("uploadFile") as [string, string, string][];
		assert.equal(uploads.length, 2, "the empty upload was retried");
		assert.equal(uploads[1]![2], "tar bytes");
		assert.match(String(double.of("run").at(-1)![1]), /tar -x/);
	});
});

test("daytona: an upload that keeps losing the bytes fails naming them, and nothing is extracted", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.upload = () => Buffer.alloc(0);
		const adapter = adapterOf(double);
		const id = await adapter.create(await adapter.ensureImage(env, "k", () => {}));
		await assert.rejects(adapter.send(id, Readable.from([Buffer.from("tar bytes")]), "/workspace/in"), /kept 0 of 9/);
		assert.equal(double.of("uploadFile").length, 3);
		assert.ok(!double.of("run").some(([, c]) => String(c).includes("tar -x")));
	});
});

test("daytona: list reports stopped and running Sandboxes, reading each one's current state, skipping destroyed ones", async () => {
	const double = sdkDouble();
	const adapter = adapterOf(double);
	await withKey(KEY, async () => {
		const image = await adapter.ensureImage(env, "k", () => {});
		const a = await adapter.create(image);
		const b = await adapter.create(image);
		const c = await adapter.create(image);
		const d = await adapter.create(image);
		await adapter.stop(b);
		double.sandboxes.get(c)!.state = "destroyed";
		double.sandboxes.get(d)!.state = "paused";
		assert.deepEqual(await adapter.list(), [
			{ id: a, state: "running" },
			{ id: b, state: "stopped" },
			{ id: d, state: "stopped" },
		]);
		assert.equal(double.of("refreshData").length, 4, "search is eventually consistent: every state is read again");
	});
});

test("daytona: a client that failed to start is created again on the next call", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.construct = () => {
			double.hooks.construct = undefined;
			throw new Error("transient");
		};
		const adapter = adapterOf(double);
		await assert.rejects(adapter.list(), /transient/);
		assert.deepEqual(await adapter.list(), []);
	});
});

/** The spending API's lifetime figures for a Sandbox, as observed (trimmed). */
const LIFETIME = {
	sandbox_id: "sbx_1-us-east-ash-1",
	first_event_at: "2026-12-06T16:15:00Z",
	last_event_at: "2026-12-06T16:20:00Z",
	last_exported_at: "2026-12-06T16:27:12.474Z",
	windows: 2,
	unpriced_windows: 0,
	usage: { duration_seconds: 310.999, billable_cpu_core_seconds: 155.4995, billable_mem_gib_seconds: 952.019, disk_gib_seconds: 499.416 },
	list_cents: { cpu: 0.8707972, mem: 0.8568171, disk: 0.0029965, total: 1.7306108 },
};

/** The daytona adapter over a `fetch` that answers every request with `status` and `body`, recording each request. */
function spending(status: number, body: unknown) {
	const requests: { url: string; authorization: string | null }[] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify(body), { status });
	}) as typeof globalThis.fetch;
	return { adapter: createDaytonaAdapter({ sdk: sdkDouble().sdk, fetch }), requests };
}

test("daytona: the Cost estimate is the spending API's lifetime list price of the Sandbox, read with the key", async () => {
	await withKey(KEY, async () => {
		const { adapter, requests } = spending(200, LIFETIME);
		assert.equal(await adapter.costEstimate!("sbx_1-us-east-ash-1"), 0.017306108);
		assert.deepEqual(requests, [
			{ url: "https://analytics.api.daytona.com/usage/spending/sandboxes/sbx_1-us-east-ash-1/lifetime", authorization: `Bearer ${KEY}` },
		]);
	});
});

test("daytona: a Sandbox the spending API does not know yet has no Cost estimate", async () => {
	await withKey(KEY, async () => {
		assert.equal(await spending(404, { message: "not found" }).adapter.costEstimate!("sbx_new"), undefined);
		assert.equal(await spending(200, {}).adapter.costEstimate!("sbx_new"), undefined);
	});
});

test("daytona: a key without read:spending rejects as not permitted; other failures reject plainly", async () => {
	await withKey(KEY, async () => {
		await assert.rejects(spending(403, { message: "forbidden" }).adapter.costEstimate!("sbx_1"), (error: Error & { code?: string; permission?: string }) => {
			assert.equal(error.code, CostEstimateNotPermittedError.CODE);
			assert.equal(error.permission, "read:spending");
			assert.match(error.message, /Daytona API key needs the read:spending scope/);
			return true;
		});
		await assert.rejects(spending(500, { message: "boom" }).adapter.costEstimate!("sbx_1"), (error: Error & { code?: string }) => {
			assert.notEqual(error.code, CostEstimateNotPermittedError.CODE);
			assert.match(error.message, /HTTP 500/);
			return true;
		});
	});
});
