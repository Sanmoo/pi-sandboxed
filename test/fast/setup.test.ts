import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const sandboxEnv = { PI_SBX: "1", PI_SBX_ADAPTER: "double" };

async function openSession(adapter: ReturnType<typeof createTempDirAdapter>) {
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: sandboxEnv });
	await h.dispose();
	return h.ui.notifications;
}

test("the Sandbox is created from the built-in environment's image, with a log line per setup step", async () => {
	const adapter = createTempDirAdapter();
	const created: string[] = [];
	const create = adapter.create;
	adapter.create = (image) => (created.push(image), create(image));

	const log = (await openSession(adapter)).map((n) => n.message);

	const image = `double:${environmentKey(BUILTIN_ENVIRONMENT, "double")}`;
	assert.deepEqual(adapter.images, [image]);
	assert.deepEqual(created, [image]);
	assert.ok(log.some((line) => /image/i.test(line) && line.includes(image)), `image line in ${log}`);
	assert.ok(log.some((line) => /sandbox/i.test(line) && line.includes("sbx-1")), `sandbox line in ${log}`);
	assert.match(log.at(-1)!, /ready in \d+(\.\d+)?s/);
});

test("a failing setup step is reported on that step's line with its cause", async () => {
	const adapter = createTempDirAdapter();
	adapter.ensureImage = async () => {
		throw new Error("build broke");
	};
	const log = await openSession(adapter);
	const failure = log.find((n) => n.type === "error");
	assert.match(failure?.message ?? "", /image.*build broke/i);
	assert.match(log.filter((n) => n.type === "error").at(-1)?.message ?? "", /session does not open/);
	assert.deepEqual(await adapter.list(), [], "no Sandbox created after a failed image");
	assert.ok(!log.some((n) => /ready in/.test(n.message)));

	const adapter2 = createTempDirAdapter();
	adapter2.create = async () => {
		throw new Error("no space left");
	};
	const failure2 = (await openSession(adapter2)).find((n) => n.type === "error");
	assert.match(failure2?.message ?? "", /sandbox.*no space left/i);
});

/** Opens a session over `adapter` with `files` in its cwd and `env`; returns the log and the session's Sandbox entry. */
async function openWith(
	adapter: ReturnType<typeof createTempDirAdapter>,
	{ files, env = {} }: { files?: Record<string, string>; env?: Record<string, string> } = {},
) {
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { ...sandboxEnv, ...env }, files });
	const sessions = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:sessions")] as Map<string, { optionalClis?: string[] }>;
	const entry = sessions.get(h.session.sessionId);
	const result = await h.callTool("bash", { command: "echo ok" });
	await h.dispose();
	return { log: h.ui.notifications, entry, result, cwd: h.cwd };
}

/** A bin dir holding only `tools` (symlinks to the host's), for a PATH that lacks everything else. */
function binWith(tools: string[]) {
	const dir = tempDir("bin");
	for (const tool of tools) {
		const target = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
		symlinkSync(target, join(dir, tool));
	}
	return dir;
}

const CONTRACT_TOOLS = ["sh", "bash", "git", "tar", "find", "grep"];

/** A project whose single profile builds `.pi-sbx/lean/` with the double adapter. */
const leanProject = { ".pi-sbx/config.json": JSON.stringify({ profiles: { lean: { adapter: "double", environment: "lean" } } }), ".pi-sbx/lean/Dockerfile": "FROM alpine" };

test("the profile's .pi-sbx/<environment>/ is the Sandbox environment", async () => {
	const adapter = createTempDirAdapter();
	const { log, cwd } = await openWith(adapter, { files: { ...leanProject, ".pi-sbx/lean/setup.sh": "echo 1" } });
	assert.deepEqual(adapter.images, [`double:${environmentKey({ dir: join(cwd, ".pi-sbx/lean") }, "double")}`]);
	assert.ok(log.some((n) => /environment/.test(n.message) && n.message.includes(join(cwd, ".pi-sbx/lean"))), JSON.stringify(log));
});

test("without a project environment, the user's default environment is used with a visible notice; without it, the built-in one", async () => {
	const config = tempDir("config");
	mkdirSync(join(config, "environment"));
	writeFileSync(join(config, "environment/Dockerfile"), "FROM debian");
	const adapter = createTempDirAdapter();
	const { log } = await openWith(adapter, { files: { ".pi-sbx/README": "no Dockerfile here" }, env: { PI_SBX_CONFIG_DIR: config } });
	assert.deepEqual(adapter.images, [`double:${environmentKey({ dir: join(config, "environment") }, "double")}`]);
	const notice = log.find((n) => n.message.includes(join(config, "environment")));
	assert.equal(notice?.type, "warning", JSON.stringify(log));

	const builtin = createTempDirAdapter();
	await openWith(builtin, { env: { PI_SBX_CONFIG_DIR: tempDir("config") } });
	assert.deepEqual(builtin.images, [`double:${environmentKey(BUILTIN_ENVIRONMENT, "double")}`]);
});

test("PI_SBX_REBUILD=1 rebuilds the profile's image when it already exists", async () => {
	const adapter = createTempDirAdapter();
	const files = leanProject;
	await openWith(adapter, { files });
	await openWith(adapter, { files });
	assert.equal(adapter.images.length, 1, "an existing Environment key is reused");
	await openWith(adapter, { files, env: { PI_SBX_REBUILD: "1" } });
	assert.equal(adapter.images.length, 2, "--rebuild builds again");
});

test("a Sandbox missing Contract tools does not open, listing every missing tool at once", async () => {
	const adapter = Object.assign(createTempDirAdapter(), { contract: ["dockerd"] });
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { ...sandboxEnv, PATH: binWith(["sh", "bash", "tar"]) } });
	try {
		const [failure, end] = h.ui.notifications.filter((n) => n.type === "error");
		assert.match(failure?.message ?? "", /contract.*git, find, grep, dockerd/i);
		assert.match(end?.message ?? "", /session does not open.*git, find, grep, dockerd/i);
		assert.equal(h.shutdowns(), 1, "the session is ended");
		await assert.rejects(h.userBash("true"), /Sandbox unreachable/);
		assert.deepEqual(await adapter.list(), [], "the failed Sandbox is removed");
	} finally {
		await h.dispose();
	}
});

test("optional CLIs found in the Sandbox are recorded on its session entry", async () => {
	const bin = binWith(CONTRACT_TOOLS);
	for (const tool of ["gh", "rg"]) {
		writeFileSync(join(bin, tool), "#!/bin/sh\n");
		chmodSync(join(bin, tool), 0o755);
	}
	const { entry, log, result } = await openWith(createTempDirAdapter(), { env: { PATH: bin } });
	assert.equal(result.isError, false, result.text);
	assert.deepEqual(entry?.optionalClis, ["rg", "gh"]);
	assert.ok(log.some((n) => /contract/.test(n.message) && /rg, gh/.test(n.message)), JSON.stringify(log));
});
