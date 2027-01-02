// The lizard adapter over the in-memory double of the Lizard API client, whose Sandboxes run the real runner as a local
// process behind a proxy that, like Lizard's, never forwards the request's close.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createLizardAdapter,
	DISK_USAGE,
	hasLizardApiKey,
	LIFETIME_MS,
	lizardApiKey,
	lizardKeyFile,
	START_RUNNER,
} from "../../src/adapters/lizard.ts";
import { LizardApiError } from "../../src/adapters/lizard-api.ts";
import { copyCheckout } from "../../src/checkout.ts";
import type { LizardConfig } from "../../src/config.ts";
import { checkContract } from "../../src/contract.ts";
import { updateEntry } from "../../src/registry.ts";
import type { SandboxConnection } from "../../src/sandbox.ts";
import { remote } from "../../src/tools/remote.ts";
import { lizardMemoryDouble } from "../helpers/lizard-memory.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LizardConfig = { projectId: "proj-1", region: "us-east-1" };
const KEY = "a".repeat(64);
process.env.LIZARD_API_KEY = "liz_test";
process.env.PI_SBX_CONFIG_DIR = tempDir("config");

/** A Sandbox environment directory holding `files`. */
function environment(files: Record<string, string> = { Dockerfile: "FROM alpine:3.22\n" }) {
	const dir = tempDir("lizard-env");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return { dir };
}

const adapterOver = (double: ReturnType<typeof lizardMemoryDouble>, config = () => CONFIG) =>
	createLizardAdapter({ config, client: double.client, pollMs: 5 });

/** The adapter over a double, with an image built and one Sandbox created. */
async function sandbox(double = lizardMemoryDouble()) {
	const adapter = adapterOver(double);
	const image = await adapter.ensureImage(environment(), KEY, () => {});
	const id = await adapter.create(image);
	const run = async (command: string, options: { env?: Record<string, string>; cwd?: string } = {}) => {
		let out = "";
		const { exitCode } = await adapter.exec(id, command, { cwd: "/workspace", ...options, onData: (d) => (out += d) });
		return { exitCode, out };
	};
	return { adapter, double, image, id, run };
}

const called = (double: ReturnType<typeof lizardMemoryDouble>, method: string) => double.calls.filter(([m]) => m === method).map(([, args]) => args as unknown[]);

test("ensureImage builds in a base Sandbox, logging the build, snapshots it under the Environment key and the region, and kills the build Sandbox", async () => {
	const double = lizardMemoryDouble();
	const adapter = adapterOver(double);
	const log: string[] = [];
	const image = await adapter.ensureImage(environment(), `${KEY}`, (line) => log.push(line));

	const [[build]] = called(double, "createSandbox") as [[{ template: string; snapshotId?: string; size: string; region: string; timeoutMs: number }]];
	assert.deepEqual({ ...build, metadata: undefined }, { projectId: "proj-1", region: "us-east-1", template: "base", size: "small", timeoutMs: LIFETIME_MS, metadata: undefined });
	const [[, name]] = called(double, "snapshot") as [[string, string]];
	assert.equal(name, `pi-sbx-${KEY.slice(0, 24)}-us-east-1`);
	assert.equal(double.snapshots.get(image)?.name, name);
	assert.ok(log.includes("step 2/2"), log.join("\n"));
	assert.equal(double.sandboxes.get("sbx-1")?.status, "deleted", "the build Sandbox is killed");

	assert.equal(await adapter.ensureImage(environment(), KEY, () => {}), image, "an Environment key already built is reused");
	assert.equal(called(double, "createSandbox").length, 1);
	const rebuilt = await adapter.ensureImage(environment(), KEY, () => {}, { rebuild: true });
	assert.notEqual(rebuilt, image);
	assert.equal(called(double, "createSandbox").length, 2);
	assert.equal(await adapter.ensureImage(environment(), KEY, () => {}), rebuilt, "the latest build is used");

	const otherRegion = adapterOver(double, () => ({ ...CONFIG, region: "us-west-2" }));
	assert.notEqual(await otherRegion.ensureImage(environment(), KEY, () => {}), rebuilt, "a snapshot restores only in its own region");
});

test("ensureImage fails with the build's output when the environment does not build, and kills the build Sandbox", async () => {
	const double = lizardMemoryDouble({ build: { exit: 3, log: "broken step\n" } });
	await assert.rejects(adapterOver(double).ensureImage(environment(), KEY, () => {}), /exit 3[\s\S]*broken step/);
	assert.equal(double.sandboxes.get("sbx-1")?.status, "deleted");
	assert.equal(double.snapshots.size, 0);
});

test("the trial's refusals name their cause; on the build, that the build Sandbox takes the Small slot", async () => {
	const double = lizardMemoryDouble();
	const adapter = adapterOver(double);
	const image = await adapter.ensureImage(environment(), KEY, () => {});
	double.refusals.set("createSandbox", new LizardApiError(403, { code: "TRIAL_SIZE_RUNNING", size: "small", sizeLimit: 1 }, "refused"));
	await assert.rejects(adapter.ensureImage(environment(), KEY, () => {}, { rebuild: true }), /TRIAL_SIZE_RUNNING.*one Small Sandbox at a time.*build Sandbox needs that slot/);
	await assert.rejects(adapter.create(image), /TRIAL_SIZE_RUNNING.*one Small Sandbox at a time.*another one is running/);
	double.refusals.set("createSandbox", new LizardApiError(403, { code: "TRIAL_SANDBOX_REGION" }, "refused"));
	await assert.rejects(adapter.create(image), /TRIAL_SANDBOX_REGION.*US regions.*us-east-1/);
	double.refusals.set("createSandbox", new LizardApiError(402, { status: "no_plan" }, "refused"));
	await assert.rejects(adapter.create(image), /no trial or plan/);
	double.refusals.set("createSandbox", new LizardApiError(403, { code: "TRIAL_SANDBOX_SIZE", allowedSizes: ["small", "mini", "nano"] }, "refused"));
	await assert.rejects(adapter.create(image, undefined, "medium"), /TRIAL_SANDBOX_SIZE.*size medium is not allowed.*"size" in the Sandbox profile/);
	double.refusals.set("createSandbox", new LizardApiError(403, { code: "SANDBOX_SIZE_NOT_ALLOWED" }, "refused"));
	await assert.rejects(adapter.create(image, undefined, "big"), /SANDBOX_SIZE_NOT_ALLOWED.*size big is not allowed/);
});

test("create restores the snapshot in small with the adapter's metadata and a 1 h deadline, then starts the runner with the image as its root", async () => {
	const { double, image, id, run } = await sandbox();
	const [, [restore]] = called(double, "createSandbox") as [unknown, [object]];
	assert.deepEqual(restore, {
		projectId: "proj-1",
		region: "us-east-1",
		template: "base",
		snapshotId: image,
		size: "small",
		timeoutMs: LIFETIME_MS,
		metadata: { "pi-sandboxed.adapter": "lizard", "pi-sandboxed.snapshot": image },
	});
	const commands = double.sandboxes.get(id)!.execs;
	assert.deepEqual(commands, [START_RUNNER]);
	// pivot_root and bwrap need the root to be a mount point, bound before the mounts it must hold.
	assert.match(START_RUNNER, /mountpoint -q \$R \|\| mount --bind \$R \$R\n(.*\n)*.*mount -t proc proc \$R\/proc/);
	assert.match(START_RUNNER, /mount -t proc proc \$R\/proc/);
	assert.match(START_RUNNER, /mount --rbind \/sys \$R\/sys/);
	assert.match(START_RUNNER, /mount --rbind \/dev \$R\/dev/);
	assert.match(START_RUNNER, /cp \/etc\/resolv.conf \$R\/etc\/resolv.conf/);
	// A chrooted process may not create user namespaces: the runner pivots into a mount namespace of its own.
	assert.match(START_RUNNER, /unshare -m python3 /);
	assert.match(START_RUNNER, /"pivot_root", "\.", "\.old"/);
	assert.doesNotMatch(START_RUNNER, /chroot/);
	assert.deepEqual(await run("pwd"), { exitCode: 0, out: `${double.hostPath(id, "/workspace")}\n` });
});

test("the build records the image's USER and fails there on one the image lacks; the launcher hands it to the runner", async () => {
	const { double } = await sandbox();
	const [[, , context]] = called(double, "writeFile") as [[string, string, Buffer]];
	const script = execFileSync("tar", ["-x", "-O", "-f", "-", "./build.sh"], { input: context, encoding: "utf8" });
	assert.match(script, /docker inspect -f '\{\{\.Config\.User\}\}' pi-sbx-build > \/img\/rootfs\/\.pi-sbx-runner\/user\n/);
	// `--own` is the runner's own check of the USER, in the image's root filesystem, so its passwd and group decide.
	assert.match(script, /PI_SBX_RUNNER_USER="\$\(cat \/img\/rootfs\/\.pi-sbx-runner\/user\)" chroot \/img\/rootfs python3 \/\.pi-sbx-runner\/runner\.py --own \/workspace\n/);
	// An image built before has no such file.
	assert.match(START_RUNNER, /if os\.path\.exists\(root \+ "\/\.pi-sbx-runner\/user"\):\n\s+env\["PI_SBX_RUNNER_USER"\] = /);
});

test("with a USER, writing a file leaves no temporary behind, not even where the user may not write", { skip: process.getuid?.() !== 0 && "needs root" }, async () => {
	const { adapter, double, id, run } = await sandbox(lizardMemoryDouble({ user: "12345" }));
	// The double's root is private to the host user, unlike an image's.
	chmodSync(double.hostPath(id, "/"), 0o755);
	chownSync(double.hostPath(id, "/workspace"), 12345, 0);
	mkdirSync(double.hostPath(id, "/etc"));
	mkdirSync(double.hostPath(id, "/tmp"));
	chmodSync(double.hostPath(id, "/tmp"), 0o1777);
	const files = remote({ run: (_ctx, operation) => operation(adapter, id) } as SandboxConnection, {} as ExtensionContext);

	await files.writeFile("/workspace/note.txt", "hello");
	assert.deepEqual(await run("cat note.txt; stat -c %u note.txt"), { exitCode: 0, out: "hello12345\n" });
	await assert.rejects(files.writeFile("/etc/note.txt", "no"), /Cannot write \/etc\/note\.txt.*Permission denied/);
	assert.deepEqual(readdirSync(double.hostPath(id, "/etc")), []);
	assert.deepEqual(readdirSync(double.hostPath(id, "/tmp")), []);
});

test("with a USER, the Contract check, the checkout copy and postCopy work, and /workspace is the user's to git", { skip: process.getuid?.() !== 0 && "needs root" }, async () => {
	const { adapter, double, id, run } = await sandbox(lizardMemoryDouble({ user: "12345" }));
	chmodSync(double.hostPath(id, "/"), 0o755);
	chownSync(double.hostPath(id, "/workspace"), 12345, 0);
	mkdirSync(double.hostPath(id, "/tmp"));
	chmodSync(double.hostPath(id, "/tmp"), 0o1777);
	const repo = tempDir("lizard-repo");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Host User");
	git("config", "user.email", "host@example.com");
	mkdirSync(join(repo, "src"));
	writeFileSync(join(repo, "src", "a.txt"), "a\n");
	git("add", ".");
	git("commit", "-q", "-m", "first");
	writeFileSync(join(repo, "untracked.txt"), "u\n");

	await checkContract(adapter, id);
	await copyCheckout(adapter, id, { cwd: repo, postCopy: ["id -u > ../tmp/posted"] }, () => {});
	assert.deepEqual(await run("cat ../tmp/posted; git status --porcelain; stat -c %u . src src/a.txt .git untracked.txt"), {
		exitCode: 0,
		out: "12345\n?? untracked.txt\n12345\n12345\n12345\n12345\n12345\n",
	});
	assert.equal((await run("git add . && git commit -qm second")).exitCode, 0);
});

test("exec runs bash through the runner with only the given env, streams output and returns the exit code", async () => {
	const { double, id, run } = await sandbox();
	process.env.PI_SBX_LIZARD_HOST_SECRET = "leak";
	try {
		assert.deepEqual(await run('echo "$GREETING"; echo err >&2; exit 3', { env: { GREETING: "hi there" } }), { exitCode: 3, out: "hi there\nerr\n" });
		assert.deepEqual(await run('echo "[$PI_SBX_LIZARD_HOST_SECRET]"'), { exitCode: 0, out: "[]\n" });
	} finally {
		delete process.env.PI_SBX_LIZARD_HOST_SECRET;
	}
	assert.equal((await run("head -c 3000000 /dev/zero | tr '\\0' x")).out.length, 3_000_000);
	assert.deepEqual(double.sandboxes.get(id)!.execs, [START_RUNNER], "commands never use the native exec, which stops at 600 s");
});

test("aborting exec rejects and kills the command's process group through the runner's kill route", async () => {
	const { adapter, double, id, run } = await sandbox();
	await assert.rejects(adapter.exec(id, "(sleep 1; touch child-finished) & sleep 1; touch finished", { cwd: "/workspace", signal: AbortSignal.timeout(300) }));
	assert.ok(double.sandboxes.get(id)!.requests.includes("POST /kill"));
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.deepEqual(await run("ls"), { exitCode: 0, out: "" }, "neither the command nor its child kept running");
	await assert.rejects(adapter.exec(id, "touch never", { cwd: "/workspace", signal: AbortSignal.abort() }));
});

test("send extracts a tar into a directory and receive returns a path under its basename", async () => {
	const { adapter, id, run } = await sandbox();
	const hostDir = tempDir("lizard-host");
	writeFileSync(join(hostDir, "a.txt"), "payload");
	await adapter.send(id, spawn("tar", ["-c", "-C", hostDir, "-f", "-", "a.txt"]).stdout, "/workspace/in/deep");
	assert.deepEqual(await run("cat in/deep/a.txt"), { exitCode: 0, out: "payload" });

	const outDir = tempDir("lizard-host");
	const untar = spawn("tar", ["-x", "-C", outDir, "-f", "-"], { stdio: ["pipe", "ignore", "inherit"] });
	(await adapter.receive(id, "/workspace/in")).pipe(untar.stdin);
	assert.deepEqual(await once(untar, "close"), [0, null]);
	assert.equal(readFileSync(join(outDir, "in/deep/a.txt"), "utf8"), "payload");
	await assert.rejects(adapter.receive(id, "/workspace/missing"), /HTTP 404.*no such file/);
});

test("stop pauses, resume starts the runner again, destroy kills; list confirms each Sandbox by its metadata", async () => {
	const { adapter, double, image, id, run } = await sandbox();
	await run("echo kept > kept");
	await adapter.stop(id);
	assert.deepEqual(await adapter.list(), [{ id, state: "stopped" }]);
	await assert.rejects(run("true"));

	await adapter.resume(id);
	assert.deepEqual(double.sandboxes.get(id)!.execs, [START_RUNNER, DISK_USAGE, START_RUNNER], "a resume boots fresh: mounts and runner again");
	assert.deepEqual(await adapter.list(), [{ id, state: "running" }]);
	assert.deepEqual(await run("cat kept"), { exitCode: 0, out: "kept\n" });

	// Another process's Sandbox is known through the registry; one without the adapter's metadata is not the adapter's.
	const other = await adapterOver(double).create(image);
	updateEntry("lizard", other, "/repo", () => {});
	const { sandboxId: foreign } = await double.client.createSandbox({ projectId: "proj-1", region: "us-east-1", template: "base", size: "small", timeoutMs: 1000 });
	updateEntry("lizard", foreign, "/repo", () => {});
	assert.deepEqual((await adapter.list()).map((s) => s.id).sort(), [id, other].sort());

	await adapter.destroy(id);
	assert.equal(double.sandboxes.get(id)?.status, "deleted");
	assert.deepEqual((await adapter.list()).map((s) => s.id), [other]);
});

test("keepAlive pushes the deadline to now + 1 h on each beat, warns and retries on failure, stops on release and gives up quietly at the trial's cap", async () => {
	const double = lizardMemoryDouble();
	const adapter = createLizardAdapter({ config: () => CONFIG, client: double.client, pollMs: 5, keepAliveMs: 20 });
	const id = await adapter.create(await adapter.ensureImage(environment(), KEY, () => {}));
	const beats = () => called(double, "setTimeout");
	const until = async (what: string, condition: () => boolean) => {
		const deadline = Date.now() + 3000;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
			await sleep(5);
		}
	};
	const warnings: string[] = [];
	let release = adapter.keepAlive!(id, (message) => warnings.push(message));
	await until("two beats", () => beats().length >= 2);
	assert.deepEqual(beats()[0], [id, LIFETIME_MS]);

	double.refusals.set("setTimeout", new LizardApiError(500, { error: "boom" }, "boom"));
	await until("a warning", () => warnings.length > 0);
	assert.match(warnings[0], /keepAlive.*Lizard Sandbox.*boom/);
	double.refusals.delete("setTimeout");
	let count = beats().length;
	await until("beats again", () => beats().length > count);
	release();
	count = beats().length;
	await sleep(60);
	assert.equal(beats().length, count, "no beat after release");

	warnings.length = 0;
	double.refusals.set("setTimeout", new LizardApiError(403, { error: "TRIAL_SANDBOX_LIFETIME", maxTimeoutMs: LIFETIME_MS }, "capped"));
	release = adapter.keepAlive!(id, (message) => warnings.push(message));
	await until("a beat", () => beats().length > count);
	count = beats().length;
	await sleep(60);
	release();
	assert.equal(beats().length, count, "given up at the cap");
	assert.deepEqual(warnings, []);
});

test("without the lizard block or LIZARD_API_KEY nothing is called and the error says what is missing", async () => {
	const double = lizardMemoryDouble();
	process.env.PI_SBX_CONFIG_DIR = tempDir("config");
	const unset = createLizardAdapter({ client: double.client });
	await assert.rejects(unset.ensureImage(environment(), KEY, () => {}), /lizard adapter is not set up: run pi-sbx lizard-setup/);
	delete process.env.LIZARD_API_KEY;
	try {
		await assert.rejects(adapterOver(double).ensureImage(environment(), KEY, () => {}), /LIZARD_API_KEY.*run pi-sbx lizard-setup/);
	} finally {
		process.env.LIZARD_API_KEY = "liz_test";
	}
	assert.deepEqual(double.calls, []);
});

test("without LIZARD_API_KEY the key is read from the key file, and the error names both", () => {
	const saved = { env: process.env.LIZARD_API_KEY, dir: process.env.PI_SBX_CONFIG_DIR };
	delete process.env.LIZARD_API_KEY;
	process.env.PI_SBX_CONFIG_DIR = tempDir("config");
	try {
		assert.equal(hasLizardApiKey(), false);
		assert.throws(lizardApiKey, (e: Error) => e.message.includes("LIZARD_API_KEY") && e.message.includes(lizardKeyFile()));
		mkdirSync(process.env.PI_SBX_CONFIG_DIR, { recursive: true });
		writeFileSync(lizardKeyFile(), "liz_from_file\n");
		assert.equal(hasLizardApiKey(), true);
		assert.equal(lizardApiKey(), "liz_from_file");
		process.env.LIZARD_API_KEY = "liz_env";
		assert.equal(lizardApiKey(), "liz_env", "the variable wins");
	} finally {
		process.env.LIZARD_API_KEY = saved.env;
		process.env.PI_SBX_CONFIG_DIR = saved.dir;
	}
});
