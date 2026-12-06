// The daytona adapter over a double of the Daytona SDK: snapshot, labels, dockerd, credentials and refusal without a key.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { createDaytonaAdapter, type DaytonaSdk } from "../../src/adapters/daytona.ts";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { tempDir } from "../helpers/temp.ts";

const KEY = "dtn_secret_key_for_tests";

interface FakeSandbox {
	id: string;
	state: string;
	labels: Record<string, string>;
}

/** A Daytona SDK double: every call is recorded in `calls`; `snapshots`/`sandboxes` hold what it "has". */
function sdkDouble({ buildFails }: { buildFails?: string } = {}) {
	const hooks: { snapshotGet?: (name: string) => void; get?: (id: string) => Promise<void> | void; construct?: () => void } = {};
	const calls: { method: string; args: unknown[] }[] = [];
	const record = (method: string, ...args: unknown[]) => calls.push({ method, args });
	const snapshots = new Map<string, { state: string }>();
	const sandboxes = new Map<string, FakeSandbox>();
	const files = new Map<string, Buffer>();
	let next = 0;

	const handle = (sb: FakeSandbox) => ({
		...sb,
		get state() {
			return sb.state;
		},
		start: async () => void (record("start", sb.id), (sb.state = "started")),
		stop: async () => void (record("stop", sb.id), (sb.state = "stopped")),
		delete: async () => void (record("delete", sb.id), sandboxes.delete(sb.id)),
		process: {
			executeCommand: async (command: string, cwd?: string, env?: Record<string, string>, timeout?: number) => {
				record("executeCommand", sb.id, command, cwd, env, timeout);
				return { exitCode: 0, result: "" };
			},
		},
		fs: {
			uploadFileStream: async (source: Readable, path: string) => {
				files.set(path, await buffer(source));
				record("uploadFileStream", sb.id, path, files.get(path)!.toString("latin1"));
			},
			downloadFileStream: async (path: string) => (record("downloadFileStream", sb.id, path), Readable.from([files.get(path) ?? Buffer.alloc(0)])),
		},
	});

	const sdk: DaytonaSdk = {
		Daytona: class {
			constructor(config: { apiKey: string }) {
				record("new Daytona", config);
				hooks.construct?.();
			}
			snapshot = {
				get: async (name: string) => {
					record("snapshot.get", name);
					hooks.snapshotGet?.(name);
					const s = snapshots.get(name);
					// As the SDK's DaytonaNotFoundError.
					if (!s) throw Object.assign(new Error(`snapshot ${name} not found`), { statusCode: 404 });
					return { ...s };
				},
				create: async (params: { name: string; entrypoint?: string[] }, options?: { onLogs?: (chunk: string) => void }) => {
					record("snapshot.create", params);
					options?.onLogs?.(`Creating snapshot ${params.name} (building)`);
					if (buildFails) {
						options?.onLogs?.(buildFails);
						snapshots.set(params.name, { state: "build_failed" });
						throw new Error(`Failed to create snapshot. Name: ${params.name} Reason: build failed`);
					}
					snapshots.set(params.name, { state: "active" });
					return {};
				},
				delete: async (name: string) => void (record("snapshot.delete", name), snapshots.delete(name)),
			};
			create = async (params: { snapshot?: string; labels?: Record<string, string> }) => {
				record("create", params);
				const sb = { id: `sb-${++next}`, state: "started", labels: params.labels ?? {} };
				sandboxes.set(sb.id, sb);
				return handle(sb);
			};
			get = async (id: string) => {
				record("get", id);
				await hooks.get?.(id);
				const sb = sandboxes.get(id);
				if (!sb) throw new Error(`sandbox ${id} not found`);
				return handle(sb);
			};
			list = (query?: { labels?: Record<string, string> }) => {
				record("list", query);
				const all = [...sandboxes.values()].filter((sb) =>
					Object.entries(query?.labels ?? {}).every(([k, v]) => sb.labels[k] === v),
				);
				return (async function* () {
					for (const sb of all) yield handle(sb);
				})();
			};
		},
		Image: {
			fromDockerfile: (path: string, options?: { strictContext?: boolean }) => {
				record("Image.fromDockerfile", path, options);
				return { dockerfile: path };
			},
		},
	} as unknown as DaytonaSdk;
	return { sdk, calls, hooks, snapshots, sandboxes, of: (method: string) => calls.filter((c) => c.method === method).map((c) => c.args) };
}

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

const env = { dir: tempDir("daytona-env") };

test("daytona: Contract needs dockerd", () => {
	assert.deepEqual(createDaytonaAdapter({ sdk: sdkDouble().sdk }).contract, ["dockerd"]);
});

test("daytona: without an API key every operation fails naming DAYTONA_API_KEY, and the SDK is never used", async () => {
	const double = sdkDouble();
	const adapter = createDaytonaAdapter({ sdk: double.sdk });
	await withKey(undefined, async () => {
		await assert.rejects(adapter.ensureImage(env, "k", () => {}), /DAYTONA_API_KEY/);
		await assert.rejects(adapter.list(), /DAYTONA_API_KEY/);
		await assert.rejects(adapter.create("pi-sbx-k"), /DAYTONA_API_KEY/);
	});
	assert.deepEqual(double.calls, []);
});

test("daytona: without an API key the session does not open and says why", async () => {
	const double = sdkDouble();
	const h = await startSeam1({
		extensions: [createExtension({ daytona: createDaytonaAdapter({ sdk: double.sdk }) })],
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

test("daytona: the snapshot is named by the Environment key, built from the environment dir with strictContext and `sleep infinity`, and reused", async () => {
	const double = sdkDouble();
	const adapter = createDaytonaAdapter({ sdk: double.sdk });
	const log: string[] = [];
	await withKey(KEY, async () => {
		assert.equal(await adapter.ensureImage(env, "abc123", (line) => log.push(line)), "pi-sbx-abc123");
		assert.deepEqual(double.of("new Daytona"), [[{ apiKey: KEY }]]);
		assert.deepEqual(double.of("Image.fromDockerfile"), [[join(env.dir, "Dockerfile"), { strictContext: true }]]);
		const [[params]] = double.of("snapshot.create") as [[{ name: string; image: unknown; entrypoint: string[] }]];
		assert.equal(params.name, "pi-sbx-abc123");
		assert.deepEqual(params.image, { dockerfile: join(env.dir, "Dockerfile") });
		assert.deepEqual(params.entrypoint, ["sleep", "infinity"]);
		assert.ok(log.some((l) => l.includes("Creating snapshot")), "build logs are forwarded");

		assert.equal(await adapter.ensureImage(env, "abc123", () => {}), "pi-sbx-abc123");
		assert.equal(double.of("snapshot.create").length, 1, "an existing snapshot is reused");

		await adapter.ensureImage(env, "abc123", () => {}, { rebuild: true });
		assert.deepEqual(double.of("snapshot.delete"), [["pi-sbx-abc123"]]);
		assert.equal(double.of("snapshot.create").length, 2, "--rebuild builds again");
	});
});

test("daytona: a failed build includes its output, removes the failed snapshot, and explains amd64 for a platform mismatch", async () => {
	await withKey(KEY, async () => {
		const failing = sdkDouble({ buildFails: "RUN exit 3: broken step" });
		await assert.rejects(createDaytonaAdapter({ sdk: failing.sdk }).ensureImage(env, "k", () => {}), /broken step/);
		assert.deepEqual(failing.of("snapshot.delete"), [["pi-sbx-k"]]);

		const arm = sdkDouble({ buildFails: "error: no match for platform in manifest" });
		await assert.rejects(createDaytonaAdapter({ sdk: arm.sdk }).ensureImage(env, "k", () => {}), /amd64/);
	});
});

test("daytona: create labels the Sandbox, starts dockerd (also on resume), and the API key never reaches the Sandbox", async () => {
	const double = sdkDouble();
	const adapter = createDaytonaAdapter({ sdk: double.sdk, labels: { run: "r1" } });
	await withKey(KEY, async () => {
		const id = await adapter.create("pi-sbx-abc123");
		const [[params]] = double.of("create") as [[Record<string, unknown>]];
		assert.equal(params.snapshot, "pi-sbx-abc123");
		assert.deepEqual(params.labels, { "pi-sandboxed.adapter": "daytona", run: "r1" });
		const started = () => double.of("executeCommand").filter(([, command]) => String(command).includes("dockerd")).length;
		assert.equal(started(), 1, "dockerd is started after create");

		await adapter.exec(id, "echo hi", { cwd: "/workspace", env: { GH_TOKEN: "gh" } });
		await adapter.send(id, Readable.from([Buffer.from("tar bytes")]), "/workspace/in");
		await adapter.stop(id);
		await adapter.resume(id);
		assert.equal(started(), 2, "dockerd is started again after resume");
		assert.deepEqual(await adapter.list(), [{ id, state: "running" }]);
		assert.deepEqual(double.of("list"), [[{ labels: { "pi-sandboxed.adapter": "daytona", run: "r1" } }]]);

		const toSandbox = double.calls.filter((c) => c.method !== "new Daytona");
		assert.ok(!JSON.stringify(toSandbox).includes(KEY), JSON.stringify(toSandbox));
		assert.equal(params.envVars, undefined);
	});
});

test("daytona: exec passes cwd and env to the SDK, not in the command, with no server-side time limit", async () => {
	const double = sdkDouble();
	const adapter = createDaytonaAdapter({ sdk: double.sdk });
	await withKey(KEY, async () => {
		const id = await adapter.create("pi-sbx-k");
		const out: string[] = [];
		assert.deepEqual(await adapter.exec(id, "echo hi", { cwd: "/tmp", env: { A: "secret-a" }, onData: (d) => out.push(String(d)) }), {
			exitCode: 0,
		});
		const [, command, cwd, execEnv, timeout] = double.of("executeCommand").at(-1)!;
		assert.equal(cwd, "/tmp");
		assert.deepEqual(execEnv, { A: "secret-a" });
		assert.equal(timeout, 0);
		assert.ok(!String(command).includes("secret-a"));
	});
});

test("daytona: list reports stopped and running Sandboxes, skipping destroyed ones", async () => {
	const double = sdkDouble();
	const adapter = createDaytonaAdapter({ sdk: double.sdk });
	await withKey(KEY, async () => {
		const a = await adapter.create("s");
		const b = await adapter.create("s");
		const c = await adapter.create("s");
		await adapter.stop(b);
		double.sandboxes.get(c)!.state = "destroyed";
		assert.deepEqual(await adapter.list(), [
			{ id: a, state: "running" },
			{ id: b, state: "stopped" },
		]);
	});
});

test("daytona: a snapshot still building is waited for, not deleted; a failed one is deleted and rebuilt", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.snapshots.set("pi-sbx-k", { state: "building" });
		let gets = 0;
		double.hooks.snapshotGet = () => void (++gets === 2 && double.snapshots.set("pi-sbx-k", { state: "active" }));
		assert.equal(await createDaytonaAdapter({ sdk: double.sdk }).ensureImage(env, "k", () => {}), "pi-sbx-k");
		assert.deepEqual(double.of("snapshot.delete"), []);
		assert.deepEqual(double.of("snapshot.create"), []);

		const failed = sdkDouble();
		failed.snapshots.set("pi-sbx-k", { state: "error" });
		await createDaytonaAdapter({ sdk: failed.sdk }).ensureImage(env, "k", () => {});
		assert.deepEqual(failed.of("snapshot.delete"), [["pi-sbx-k"]]);
		assert.equal(failed.of("snapshot.create").length, 1);
	});
});

test("daytona: an error looking up the snapshot other than not-found is reported, not taken as a missing snapshot", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.snapshotGet = () => {
			throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
		};
		await assert.rejects(createDaytonaAdapter({ sdk: double.sdk }).ensureImage(env, "k", () => {}), /Unauthorized/);
		assert.deepEqual(double.of("snapshot.create"), []);
	});
});

test("daytona: a client that failed to start is created again on the next call", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		double.hooks.construct = () => {
			double.hooks.construct = undefined;
			throw new Error("transient");
		};
		const adapter = createDaytonaAdapter({ sdk: double.sdk });
		await assert.rejects(adapter.list(), /transient/);
		assert.deepEqual(await adapter.list(), []);
	});
});

test("daytona: an abort while the Sandbox is being looked up runs nothing", async () => {
	await withKey(KEY, async () => {
		const double = sdkDouble();
		const adapter = createDaytonaAdapter({ sdk: double.sdk });
		const id = await adapter.create("s");
		const controller = new AbortController();
		double.hooks.get = () => controller.abort(new Error("stop"));
		const before = double.of("executeCommand").length;
		await assert.rejects(adapter.exec(id, "sleep 100", { cwd: "/", signal: controller.signal }), /stop/);
		assert.equal(double.of("executeCommand").length, before);
	});
});
