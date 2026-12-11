// The lizard adapter's Cost estimate (#112): Lizard gives cost per project only, so the adapter computes it from the
// time it saw the Sandbox running, at the `pricePerHour` Lizard returns, plus the disk used while paused, over the
// real adapter on the in-memory double of the Lizard API client with a fake clock.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { formatCost } from "../../src/adapter.ts";
import { createLizardAdapter } from "../../src/adapters/lizard.ts";
import type { LizardConfig } from "../../src/config.ts";
import { lizardMemoryDouble } from "../helpers/lizard-memory.ts";
import { tempDir } from "../helpers/temp.ts";

const CONFIG: LizardConfig = { projectId: "proj-1", region: "us-east-1" };
const HOUR = 3_600_000;
process.env.LIZARD_API_KEY = "liz_test";

beforeEach(() => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("lizard-cost-config");
});

async function setup() {
	const double = lizardMemoryDouble();
	const clock = { now: 0 };
	/** A new adapter each call, as a new process (`pi-sbx prune`, a reattach) would have. */
	const adapter = () => createLizardAdapter({ config: () => CONFIG, client: double.client, pollMs: 5, now: () => clock.now });
	const dir = tempDir("lizard-env");
	writeFileSync(join(dir, "Dockerfile"), "FROM alpine:3.22\n");
	const image = await adapter().ensureImage({ dir }, "a".repeat(64), () => {});
	return { double, clock, adapter, image };
}

const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("a running Sandbox costs the hours it ran at the pricePerHour Lizard returns, so a new price changes it", async () => {
	const { double, clock, adapter, image } = await setup();
	const id = await adapter().create(image);
	near(await adapter().costEstimate!(id), 0);
	assert.equal(formatCost((await adapter().costEstimate!(id))!), "<$0.01", "a new Sandbox shows a coherent estimate");

	clock.now = 2 * HOUR;
	near(await adapter().costEstimate!(id), 0.0324);
	double.reported.pricePerHour = 0.0324;
	near(await adapter().costEstimate!(id), 0.0648);
	assert.equal(formatCost((await adapter().costEstimate!(id))!), "~$0.06");
});

test("a Sandbox that ran and stayed paused costs its running hours plus the disk it used at the pause, at $0.14/GB-month", async () => {
	const { double, clock, adapter, image } = await setup();
	const id = await adapter().create(image);
	clock.now = 2 * HOUR;
	double.reported.diskKiB = 1_953_125; // 2 GB
	await adapter().stop(id);

	clock.now = 2 * HOUR + 30 * 24 * HOUR;
	near(await adapter().costEstimate!(id), 0.0324 + 0.28);
	assert.equal(formatCost((await adapter().costEstimate!(id))!), "~$0.31");

	await adapter().resume(id);
	clock.now += HOUR;
	near(await adapter().costEstimate!(id), 0.0486 + 0.28);
});

test("no estimate for a Sandbox without a record or a flat price, nor once it is gone", async () => {
	const { double, adapter, image } = await setup();
	const { sandboxId: foreign } = await double.client.createSandbox({ projectId: "proj-1", region: "us-east-1", template: "base", size: "small", timeoutMs: 1000 });
	assert.equal(await adapter().costEstimate!(foreign), undefined, "created elsewhere: no record");

	const id = await adapter().create(image);
	double.reported.pricePerHour = null;
	assert.equal(await adapter().costEstimate!(id), undefined, "usage-billed");
	double.reported.pricePerHour = 0.0162;
	await adapter().destroy(id);
	assert.equal(await adapter().costEstimate!(id), undefined);
});
