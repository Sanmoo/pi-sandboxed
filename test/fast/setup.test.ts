import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILTIN_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { createExtension } from "../../src/index.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";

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
	assert.deepEqual(await adapter.list(), [], "no Sandbox created after a failed image");
	assert.ok(!log.some((n) => /ready in/.test(n.message)));

	const adapter2 = createTempDirAdapter();
	adapter2.create = async () => {
		throw new Error("no space left");
	};
	const failure2 = (await openSession(adapter2)).find((n) => n.type === "error");
	assert.match(failure2?.message ?? "", /sandbox.*no space left/i);
});
