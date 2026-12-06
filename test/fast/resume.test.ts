// Resuming a session with Sandbox profiles (#44): the recorded (adapter, profile) decides, and switching needs --recreate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

type Adapters = { double: TempDirAdapter; other: TempDirAdapter };

const doubles = (): Adapters => ({ double: createTempDirAdapter("double"), other: createTempDirAdapter("other") });
const config = (value: unknown) => ({ ".pi-sbx/config.json": JSON.stringify(value) });
const environments = { ".pi-sbx/lean/Dockerfile": "FROM alpine", ".pi-sbx/tools/Dockerfile": "FROM debian" };
/** Two profiles on the same adapter and one on another; `lean` is the default. */
const profiles = (defaultProfile = "lean") => ({
	...environments,
	...config({
		default: defaultProfile,
		profiles: {
			lean: { adapter: "double", environment: "lean" },
			tools: { adapter: "double", environment: "tools" },
			remote: { adapter: "other", environment: "lean" },
		},
	}),
});

/** Opens (or resumes `sessionFile`) a sandbox-mode session with `files` in its cwd and `env` typed on pi-sbx. */
async function session(
	adapters: Adapters,
	{ files, env = {}, sessionFile }: { files: Record<string, string>; env?: Record<string, string>; sessionFile?: string },
	body: (h: Seam1) => Promise<void> = async () => {},
) {
	const h = await startSeam1({
		extensions: [createExtension(adapters)],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_RECREATE: undefined, PI_SBX_CONFIG_DIR: tempDir("config"), ...env },
		persist: true,
		sessionFile,
		files,
	});
	try {
		await body(h);
	} finally {
		await h.dispose();
	}
	return { file: h.sessionFile!, status: h.ui.statuses.get("pi-sbx"), log: h.ui.notifications, shutdowns: h.shutdowns() };
}

/** A session that wrote a file into its Sandbox, then quit. */
const previous = (adapters: Adapters, files: Record<string, string>, env: Record<string, string> = {}) =>
	session(adapters, { files, env }, async (h) => {
		const r = await h.callTool("bash", { command: "echo kept > notes" });
		assert.equal(r.isError, false, r.text);
	});

const log = (opened: { log: { message: string }[] }) => opened.log.map((n) => n.message).join("\n");

test("resuming without flags reattaches the recorded profile's Sandbox, even after the project's default changed", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
	const resumed = await session(adapters, { files: profiles("remote"), sessionFile: file }, async (h) => {
		assert.equal((await h.callTool("bash", { command: "cat notes" })).text, "kept\n");
	});
	assert.equal(resumed.status, "sbx · tools (double) · running");
	assert.match(log(resumed), /reattached sbx-1/);
	assert.deepEqual(await adapters.other.list(), []);
});

test("resuming with the recorded profile or adapter typed again reattaches", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
	assert.match(log(await session(adapters, { files: profiles(), env: { PI_SBX_PROFILE: "tools" }, sessionFile: file })), /reattached sbx-1/);

	const adHoc = doubles();
	const ad = await previous(adHoc, profiles(), { PI_SBX_ADAPTER: "other" });
	assert.match(log(await session(adHoc, { files: profiles(), env: { PI_SBX_ADAPTER: "other" }, sessionFile: ad.file })), /reattached sbx-1/);
});

test("resuming with another profile or adapter does not open the session and suggests --recreate, leaving the Sandbox alone", async () => {
	const cases: [string, Record<string, string>][] = [
		["another profile on the same adapter", { PI_SBX_PROFILE: "lean" }],
		["another profile on another adapter", { PI_SBX_PROFILE: "remote" }],
		["an ad hoc adapter", { PI_SBX_ADAPTER: "double" }],
	];
	for (const [what, env] of cases) {
		const adapters = doubles();
		const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
		const refused = await session(adapters, { files: profiles(), env, sessionFile: file });
		assert.match(log(refused), /session does not open: .*"tools".*--recreate/, what);
		assert.equal(refused.shutdowns, 1, what);
		assert.deepEqual([...(await adapters.double.list()), ...(await adapters.other.list())], [{ id: "sbx-1", state: "stopped" }], what);
	}
});

/** Prompts once and returns everything the model was sent. */
async function modelContext(h: Seam1) {
	let sent = "";
	h.faux.setResponses([(context) => ((sent = JSON.stringify(context.messages)), fauxAssistantMessage(fauxText("ok")))]);
	await h.session.prompt("hello");
	return sent;
}

test("--recreate opens a new Sandbox of the resolved profile, tells the agent the state was lost, and leaves the old one to prune", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
	const recreated = await session(adapters, { files: profiles(), env: { PI_SBX_PROFILE: "remote", PI_SBX_RECREATE: "1" }, sessionFile: file }, async (h) => {
		assert.match(await modelContext(h), /previous Sandbox.*sbx-1.*state.*lost/i);
	});
	assert.equal(recreated.status, "sbx · remote (other) · running");
	assert.deepEqual(await adapters.double.list(), [{ id: "sbx-1", state: "stopped" }], "the old Sandbox is left for prune");
	assert.deepEqual(await adapters.other.list(), [{ id: "sbx-1", state: "stopped" }]);

	const resumed = await session(adapters, { files: profiles(), sessionFile: file });
	assert.equal(resumed.status, "sbx · remote (other) · running", "the new profile is recorded");
	assert.match(log(resumed), /reattached sbx-1/);

	const same = await session(adapters, { files: profiles(), env: { PI_SBX_RECREATE: "1" }, sessionFile: file });
	assert.equal(same.status, "sbx · lean (double) · running", "without -P, --recreate opens the default profile");
	assert.match(log(same), /created sbx-2/);
});

test("a recorded profile no longer in the config does not open the session, suggesting -P with --recreate", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
	const files = { ...environments, ...config({ profiles: { lean: { adapter: "double", environment: "lean" } } }) };
	const refused = await session(adapters, { files, sessionFile: file });
	assert.match(log(refused), /session does not open: .*profile "tools" not found.*-P <profile> --recreate/);
	assert.equal(refused.shutdowns, 1);
	assert.deepEqual(await adapters.double.list(), [{ id: "sbx-1", state: "stopped" }]);
});

test("a recorded Sandbox that is gone is replaced without --recreate, with the recorded profile", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_PROFILE: "tools" });
	await adapters.double.destroy("sbx-1");
	const replaced = await session(adapters, { files: profiles(), sessionFile: file }, async (h) => {
		assert.match(await modelContext(h), /previous Sandbox.*could not be reattached.*state.*lost/i);
	});
	assert.equal(replaced.status, "sbx · tools (double) · running");
	assert.match(log(replaced), /sbx-1 no longer exists[\s\S]*created sbx-2/);
});

test("editing the profile's Dockerfile does not discard the Sandbox on resume", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles());
	const resumed = await session(adapters, { files: { ...profiles(), ".pi-sbx/lean/Dockerfile": "FROM alpine:3" }, sessionFile: file });
	assert.match(log(resumed), /reattached sbx-1/);
	assert.equal(adapters.double.images.length, 1, "no new image");
});

test("a record without a profile (older sessions, ad hoc --adapter) reattaches by its adapter when resumed without flags", async () => {
	const adapters = doubles();
	const { file } = await previous(adapters, profiles(), { PI_SBX_ADAPTER: "other" });
	const resumed = await session(adapters, { files: profiles(), sessionFile: file });
	assert.equal(resumed.status, "sbx · other · running");
	assert.match(log(resumed), /reattached sbx-1/);
	assert.deepEqual(await adapters.double.list(), []);
});
