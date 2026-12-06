// Sandbox profiles (#40): `.pi-sbx/config.json` picks the adapter and Sandbox environment of each session.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_DOCKERD_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

interface Opened {
	cwd: string;
	status?: string;
	log: { message: string; type?: string }[];
	shutdowns: number;
}

/**
 * Opens a sandbox-mode session over the adapters `double` and `other` (both temp-dir doubles), with `files` in
 * its cwd and `env` (PI_SBX_PROFILE, PI_SBX_ADAPTER…) set; no user config unless `env` names one.
 */
async function open(adapters: { double: TempDirAdapter; other: TempDirAdapter }, files: Record<string, string>, env: Record<string, string> = {}): Promise<Opened> {
	const h = await startSeam1({
		extensions: [createExtension(adapters)],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: tempDir("config"), ...env },
		files,
	});
	const opened = { cwd: h.cwd, status: h.ui.statuses.get("pi-sbx"), log: h.ui.notifications, shutdowns: h.shutdowns() };
	await h.dispose();
	return opened;
}

const doubles = () => ({ double: createTempDirAdapter("double"), other: createTempDirAdapter("other") });
const config = (value: unknown) => ({ ".pi-sbx/config.json": JSON.stringify(value) });
const imageOf = (cwd: string, environment: string, adapter: string) =>
	`${adapter}:${environmentKey({ dir: join(cwd, ".pi-sbx", environment) }, adapter)}`;

test("without .pi-sbx/config.json, the user config's adapter is used, else docker", async () => {
	const userConfig = tempDir("config");
	writeFileSync(join(userConfig, "config.json"), JSON.stringify({ adapter: "other" }));
	const adapters = doubles();
	const opened = await open(adapters, {}, { PI_SBX_CONFIG_DIR: userConfig });
	assert.equal(opened.status, "sbx · other · running");
	assert.equal(adapters.other.images.length, 1);
	assert.equal(adapters.double.images.length, 0);

	const docker = await open(doubles(), {});
	assert.match(docker.log.at(-1)?.message ?? "", /session does not open: unknown Sandbox adapter "docker"/);
});

test("pi-sbx opens the default profile, with its adapter and environment, and shows it in the status line", async () => {
	const adapters = doubles();
	const opened = await open(adapters, {
		...config({ default: "tools", profiles: { lean: { adapter: "double", environment: "lean" }, tools: { adapter: "other", environment: "tools" } } }),
		".pi-sbx/lean/Dockerfile": "FROM alpine",
		".pi-sbx/tools/Dockerfile": "FROM debian",
		".pi-sbx/tools/setup.sh": "echo tools",
	});
	assert.equal(opened.status, "sbx · tools (other) · running");
	assert.deepEqual(adapters.other.images, [imageOf(opened.cwd, "tools", "other")]);
	assert.deepEqual(adapters.double.images, []);
	assert.ok(opened.log.some((n) => n.message.includes(join(opened.cwd, ".pi-sbx/tools"))), JSON.stringify(opened.log));
});

test("a single profile is the default without declaring one", async () => {
	const adapters = doubles();
	const opened = await open(adapters, { ...config({ profiles: { only: { adapter: "other", environment: "env" } } }), ".pi-sbx/env/Dockerfile": "FROM alpine" });
	assert.equal(opened.status, "sbx · only (other) · running");
	assert.deepEqual(adapters.other.images, [imageOf(opened.cwd, "env", "other")]);
});

test("a profile named after its adapter shows the adapter once in the status line", async () => {
	const adapters = doubles();
	const files = { ...config({ profiles: { double: { adapter: "double", environment: "env" } } }), ".pi-sbx/env/Dockerfile": "FROM alpine" };
	assert.equal((await open(adapters, files)).status, "sbx · double · running");
});

test("-P opens another profile; profiles sharing an environment share its image, and an edit rebuilds only that image", async () => {
	const adapters = doubles();
	const files = {
		...config({
			default: "a",
			profiles: { a: { adapter: "double", environment: "lean" }, b: { adapter: "double", environment: "lean" }, c: { adapter: "double", environment: "tools" } },
		}),
		".pi-sbx/lean/Dockerfile": "FROM alpine",
		".pi-sbx/tools/Dockerfile": "FROM debian",
	};
	const a = await open(adapters, files);
	const b = await open(adapters, files, { PI_SBX_PROFILE: "b" });
	assert.equal(b.status, "sbx · b (double) · running");
	assert.equal(adapters.double.images.length, 1, "a and b share the lean image");
	await open(adapters, files, { PI_SBX_PROFILE: "c" });
	assert.equal(adapters.double.images.length, 2);
	const edited = { ...files, ".pi-sbx/tools/Dockerfile": "FROM debian:13" };
	await open(adapters, edited);
	assert.equal(adapters.double.images.length, 2, "the lean image is untouched by the tools edit");
	const c = await open(adapters, edited, { PI_SBX_PROFILE: "c" });
	assert.deepEqual(adapters.double.images.at(-1), imageOf(c.cwd, "tools", "double"));
	assert.equal(adapters.double.images[0], imageOf(a.cwd, "lean", "double"));
});

test("a profile without environment uses the user's default environment, else the built-in one for its adapter", async () => {
	const userConfig = tempDir("config");
	mkdirSync(join(userConfig, "environment"));
	writeFileSync(join(userConfig, "environment/Dockerfile"), "FROM debian");
	const files = config({ profiles: { remote: { adapter: "other" } } });
	const adapters = doubles();
	const opened = await open(adapters, files, { PI_SBX_CONFIG_DIR: userConfig });
	assert.equal(opened.status, "sbx · remote (other) · running");
	assert.deepEqual(adapters.other.images, [`other:${environmentKey({ dir: join(userConfig, "environment") }, "other")}`]);

	const dind = { double: createTempDirAdapter("double"), other: Object.assign(createTempDirAdapter("other"), { contract: ["dockerd"] }) };
	await open(dind, files).catch(() => {});
	assert.deepEqual(dind.other.images, [`other:${environmentKey(BUILTIN_DOCKERD_ENVIRONMENT, "other")}`]);
});

test("--adapter in a project with profiles uses the default profile's environment with the typed adapter", async () => {
	const adapters = doubles();
	const opened = await open(
		adapters,
		{ ...config({ profiles: { lean: { adapter: "double", environment: "lean" } } }), ".pi-sbx/lean/Dockerfile": "FROM alpine" },
		{ PI_SBX_ADAPTER: "other" },
	);
	assert.equal(opened.status, "sbx · other · running", "an ad hoc adapter is not the default profile");
	assert.deepEqual(adapters.other.images, [imageOf(opened.cwd, "lean", "other")]);
	assert.deepEqual(adapters.double.images, []);
});

test("an invalid profile setup does not open the session, with a clear cause and nothing created", async () => {
	const lean = { ".pi-sbx/lean/Dockerfile": "FROM alpine" };
	const two = { a: { adapter: "double", environment: "lean" }, b: { adapter: "other" } };
	const cases: [string, Record<string, string>, Record<string, string>, RegExp][] = [
		["invalid JSON", { ".pi-sbx/config.json": "{ profiles: " }, {}, /invalid project config .*config\.json/],
		["unknown adapter", config({ profiles: { p: { adapter: "podman" } } }), {}, /unknown Sandbox adapter "podman"; expected one of: double, other/],
		["unknown adapter in another profile", { ...lean, ...config({ default: "a", profiles: { ...two, c: { adapter: "podman" } } }) }, {}, /profile "c": unknown Sandbox adapter "podman"; expected one of: double, other/],
		["missing default", { ...lean, ...config({ default: "nope", profiles: two }) }, {}, /default profile "nope".*profiles: a, b/],
		["several profiles, no default", { ...lean, ...config({ profiles: two }) }, {}, /several profiles \(a, b\) and no "default"/],
		["unknown -P", { ...lean, ...config({ default: "a", profiles: two }) }, { PI_SBX_PROFILE: "c" }, /profile "c" not found.*profiles: a, b/],
		["-P without config", {}, { PI_SBX_PROFILE: "c" }, /profile "c" not found.*config\.json does not exist/],
		["environment without Dockerfile", config({ profiles: { p: { adapter: "double", environment: "gone" } } }), {}, /environment "gone" has no Dockerfile.*\.pi-sbx\/gone\/Dockerfile/],
		["environment outside .pi-sbx", config({ profiles: { p: { adapter: "double", environment: ".." } } }), {}, /"environment" must be the name of a directory in \.pi-sbx/],
		["old layout", { ".pi-sbx/Dockerfile": "FROM alpine" }, {}, /old layout: move it.*\.pi-sbx\/<name>\/.*declare a profile/],
		["idleStopMinutes not a number", config({ profiles: { p: { adapter: "double", idleStopMinutes: "10" } } }), {}, /profile "p": "idleStopMinutes" must be a positive number/],
		["idleStopMinutes not positive", config({ profiles: { p: { adapter: "double", idleStopMinutes: 0 } } }), {}, /profile "p": "idleStopMinutes" must be a positive number/],
		["old layout next to a config", { ...lean, ".pi-sbx/Dockerfile": "FROM alpine", ...config({ profiles: { a: two.a } }) }, {}, /old layout/],
	];
	for (const [what, files, env, cause] of cases) {
		const adapters = doubles();
		const opened = await open(adapters, files, env);
		const failure = opened.log.filter((n) => n.type === "error").at(-1)?.message ?? "";
		assert.match(failure, /session does not open/, what);
		assert.match(failure, cause, what);
		assert.equal(opened.shutdowns, 1, what);
		assert.deepEqual([...adapters.double.images, ...adapters.other.images], [], what);
		assert.deepEqual([...(await adapters.double.list()), ...(await adapters.other.list())], [], what);
	}
});

test("idleStopMinutes comes from the profile, else the user config, else the adapter's default", async () => {
	const userConfig = tempDir("config");
	writeFileSync(join(userConfig, "config.json"), JSON.stringify({ idleStopMinutes: 15 }));
	const files = {
		...config({ default: "own", profiles: { own: { adapter: "double", environment: "lean", idleStopMinutes: 20 }, plain: { adapter: "double", environment: "lean" } } }),
		".pi-sbx/lean/Dockerfile": "FROM alpine",
	};
	const own = doubles();
	await open(own, files, { PI_SBX_CONFIG_DIR: userConfig });
	assert.deepEqual(own.double.idleStops, [["create", 20], ["keepAlive", 20]]);

	const global = doubles();
	await open(global, files, { PI_SBX_CONFIG_DIR: userConfig, PI_SBX_PROFILE: "plain" });
	assert.deepEqual(global.double.idleStops, [["create", 15], ["keepAlive", 15]]);

	const none = doubles();
	await open(none, files, { PI_SBX_PROFILE: "plain" });
	assert.deepEqual(none.double.idleStops, [["create", undefined], ["keepAlive", undefined]]);
});

test("an invalid idleStopMinutes in the user config does not open a session whose adapter uses it", async () => {
	const userConfig = tempDir("config");
	writeFileSync(join(userConfig, "config.json"), JSON.stringify({ idleStopMinutes: -1 }));
	const adapters = doubles();
	const opened = await open(adapters, { ...config({ profiles: { p: { adapter: "double" } } }) }, { PI_SBX_CONFIG_DIR: userConfig });
	assert.match(opened.log.filter((n) => n.type === "error").at(-1)?.message ?? "", /session does not open: .*idleStopMinutes must be a positive number/);
	assert.deepEqual(await adapters.double.list(), []);
});

test("an adapter without keepAlive gets no idleStopMinutes and ignores the user config's", async () => {
	const userConfig = tempDir("config");
	writeFileSync(join(userConfig, "config.json"), JSON.stringify({ idleStopMinutes: "ignored" }));
	const adapters = doubles();
	delete (adapters.double as { keepAlive?: unknown }).keepAlive;
	const opened = await open(adapters, config({ profiles: { p: { adapter: "double", idleStopMinutes: 20 } } }), { PI_SBX_CONFIG_DIR: userConfig });
	assert.equal(opened.status, "sbx · p (double) · running");
	assert.deepEqual(adapters.double.idleStops, [["create", undefined]]);
});
