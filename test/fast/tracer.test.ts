import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";

const sandboxEnv = { PI_SBX: "1", PI_SBX_ADAPTER: "double" };

async function withSession(options: Parameters<typeof startSeam1>[0], body: (h: Seam1) => Promise<void>) {
	const h = await startSeam1(options);
	try {
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
}

test("without PI_SBX the extension registers nothing and bash runs on the host", async () => {
	const adapter = createTempDirAdapter();
	const plain = await startSeam1({ extensions: [], env: { PI_SBX: undefined } });
	const plainTools = plain.session.getAllTools().map((t) => [t.name, t.sourceInfo.source]);
	await plain.dispose();

	await withSession({ extensions: [createExtension({ double: adapter })], env: { PI_SBX: undefined } }, async (h) => {
		assert.deepEqual(
			h.session.getAllTools().map((t) => [t.name, t.sourceInfo.source]),
			plainTools,
		);
		const result = await h.callTool("bash", { command: "echo host > marker" });
		assert.equal(result.isError, false);
		assert.equal(readFileSync(join(h.cwd, "marker"), "utf8"), "host\n");
		assert.deepEqual([...h.ui.statuses], []);
		assert.deepEqual(await adapter.list(), []);
	});
});

test("with PI_SBX=1 bash runs in the Sandbox, not on the host", async () => {
	const adapter = createTempDirAdapter();
	await withSession({ extensions: [createExtension({ double: adapter })], env: sandboxEnv }, async (h) => {
		const result = await h.callTool("bash", { command: "pwd; echo sbx > marker" });
		assert.equal(result.isError, false);
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		assert.equal(readFileSync(adapter.hostPath(sandbox.id, "/workspace/marker"), "utf8"), "sbx\n");
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing written on the host cwd");
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · running");
	});
});

test("bash does not forward the host environment, only PI_* session variables", async () => {
	const adapter = createTempDirAdapter();
	await withSession(
		{ extensions: [createExtension({ double: adapter })], env: { ...sandboxEnv, HOST_SECRET: "leak" } },
		async (h) => {
			const result = await h.callTool("bash", { command: 'echo "secret=$HOST_SECRET id=${PI_SESSION_ID:+set}"' });
			assert.match(result.text, /secret= id=set/);
		},
	);
});

test("an unreachable Sandbox makes bash fail clearly and nothing runs on the host", async () => {
	const adapter = createTempDirAdapter();
	await withSession({ extensions: [createExtension({ double: adapter })], env: sandboxEnv }, async (h) => {
		const [sandbox] = await adapter.list();
		await adapter.stop(sandbox!.id);
		const result = await h.callTool("bash", { command: "echo host > marker" });
		assert.equal(result.isError, true);
		assert.match(result.text, /Sandbox unreachable.*Nothing was run on the host/s);
		assert.equal(existsSync(join(h.cwd, "marker")), false);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · unreachable");
		assert.equal(h.shutdowns(), 0, "a Sandbox lost mid-session keeps the session open");

		await adapter.resume(sandbox!.id);
		const again = await h.callTool("bash", { command: "true" });
		assert.equal(again.isError, false, again.text);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · running", "the status recovers once the Sandbox answers");
	});
});

/** Asserts a session whose setup failed: it asked Pi to shut down, ran no prompt, and ran nothing on the host. */
async function assertDidNotOpen(h: Seam1, cause: RegExp) {
	assert.equal(h.shutdowns(), 1, "the session is ended");
	const errors = h.ui.notifications.filter((n) => n.type === "error").map((n) => n.message);
	assert.match(errors.at(-1) ?? "", /session does not open/i);
	assert.match(errors.join("\n"), cause);
	let modelCalls = 0;
	h.faux.setResponses([() => (modelCalls++, fauxAssistantMessage(fauxText("hi")))]);
	await h.session.prompt("hello");
	assert.equal(modelCalls, 0, "a prompt never reaches the model");
	await assert.rejects(h.userBash("echo host > marker"), /Sandbox unreachable/);
	assert.equal(existsSync(join(h.cwd, "marker")), false);
}

test("a Sandbox that cannot be created ends the session, which runs nothing meanwhile", async () => {
	const adapter = createTempDirAdapter();
	adapter.create = async () => {
		throw new Error("provider down");
	};
	await withSession({ extensions: [createExtension({ double: adapter })], env: sandboxEnv }, async (h) => {
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · unreachable");
		await assertDidNotOpen(h, /sandbox.*provider down/i);
	});
});

test("an unknown adapter ends the session", async () => {
	await withSession(
		{ extensions: [createExtension({})], env: { PI_SBX: "1", PI_SBX_ADAPTER: "nope" } },
		async (h) => {
			assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · nope · unreachable");
			await assertDidNotOpen(h, /unknown Sandbox adapter "nope"/);
		},
	);
});

test("a bash timeout is reported as a timeout, not as an unreachable Sandbox", async () => {
	const adapter = createTempDirAdapter();
	await withSession({ extensions: [createExtension({ double: adapter })], env: sandboxEnv }, async (h) => {
		const result = await h.callTool("bash", { command: "sleep 5", timeout: 0.2 });
		assert.equal(result.isError, true);
		assert.match(result.text, /timed out after 0.2 seconds/);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · running");
	});
});
