// The lambda-microvm Cost estimate (Seam 1, over the in-memory double): the seconds the runner counted between its run,
// suspend and resume hooks, at the list price `pricing:GetProducts` gives for the architecture, plus snapshots.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { CostEstimateNotPermittedError } from "../../src/adapter.ts";
import { createLambdaMicrovmAdapter } from "../../src/adapters/lambda-microvm.ts";
import type { LambdaMicrovmConfig } from "../../src/config.ts";
import { createExtension } from "../../src/index.ts";
import { STATUS_KEY } from "../../src/sandbox.ts";
import { lambdaMicrovmsMemoryDouble } from "../helpers/lambda-microvms-memory.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { tempDir } from "../helpers/temp.ts";

const HOUR = 60 * 60_000;
const CONFIG: LambdaMicrovmConfig = {
	region: "us-east-1",
	bucket: "pi-sbx-123456789012-us-east-1",
	buildRoleArn: "arn:aws:iam::123456789012:role/pi-sbx-microvm-build",
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The adapter over `double` with a MicroVM of `architecture` created. */
async function microvm(double: ReturnType<typeof lambdaMicrovmsMemoryDouble>, architecture: "arm64" | "x86_64" = "arm64") {
	const adapter = createLambdaMicrovmAdapter({ config: () => CONFIG, clients: double.clients, fetch: double.fetch });
	const dir = tempDir("lm-env");
	writeFileSync(join(dir, "Dockerfile"), "FROM alpine:3.22\n");
	const id = await adapter.create(await adapter.ensureImage({ dir }, `key-${architecture}`, () => {}, { image: { architecture, memoryMiB: 2048 } }));
	return { adapter, id };
}

test("the Cost estimate is the seconds on at the architecture's list price, plus a snapshot read per start and a write per suspend; suspended time does not count", async () => {
	mock.timers.enable({ apis: ["Date"] });
	try {
		for (const [architecture, expected] of [["arm64", 0.2029326272], ["x86_64", 0.2368170872]] as const) {
			const double = lambdaMicrovmsMemoryDouble();
			const { adapter, id } = await microvm(double, architecture);
			mock.timers.tick(HOUR);
			await adapter.stop(id);
			mock.timers.tick(2 * HOUR);
			await adapter.resume(id);
			mock.timers.tick(HOUR / 2);
			// 5400 s × (1 vCPU + 2 GB) + 2 GB × (2 reads + 1 write), at us-east-1 list prices.
			assert.ok(Math.abs((await adapter.costEstimate!(id))! - expected) < 1e-9, architecture);
			const groups = double.calls.filter(([method]) => method === "getProducts").map(([, input]) => input);
			assert.ok(groups.length > 0, "asked the Price List API");
			assert.ok(
				groups.every((input: any) => input.ServiceCode === "AWSLambda" && input.Filters.some((f: any) => f.Field === "regionCode" && f.Value === "us-east-1")),
			);
		}
	} finally {
		mock.timers.reset();
	}
});

test("without pricing:GetProducts the Cost estimate rejects with CostEstimateNotPermittedError naming it", async () => {
	const { adapter, id } = await microvm(lambdaMicrovmsMemoryDouble({ pricingDenied: true }));
	await assert.rejects(adapter.costEstimate!(id), (error: CostEstimateNotPermittedError) => {
		assert.equal(error.code, CostEstimateNotPermittedError.CODE);
		assert.equal(error.permission, "pricing:GetProducts");
		assert.match(error.message, /pricing:GetProducts/);
		return true;
	});
});

test("without pricing:GetProducts the Cost estimate names the permission even when the MicroVM cannot be looked up", async () => {
	const { adapter } = await microvm(lambdaMicrovmsMemoryDouble({ pricingDenied: true }));
	await assert.rejects(adapter.costEstimate!("vm-gone"), (error: CostEstimateNotPermittedError) => {
		assert.equal(error.code, CostEstimateNotPermittedError.CODE);
		return true;
	});
});

test("repeated Cost estimates look a MicroVM's image settings up once", async () => {
	const double = lambdaMicrovmsMemoryDouble();
	const { adapter, id } = await microvm(double);
	const lookups = () => double.calls.filter(([method]) => method === "getMicrovmImageVersion").length;
	await adapter.costEstimate!(id);
	const first = lookups();
	await adapter.costEstimate!(id);
	assert.equal(lookups(), first);
});

/** A lambda-microvm session over `double`, run through `body`. */
async function session(double: ReturnType<typeof lambdaMicrovmsMemoryDouble>, body: (h: Awaited<ReturnType<typeof startSeam1>>) => Promise<void>) {
	const config = tempDir("config");
	writeFileSync(join(config, "config.json"), JSON.stringify({ lambdaMicrovm: CONFIG }));
	const adapter = createLambdaMicrovmAdapter({ clients: double.clients, fetch: double.fetch });
	const h = await startSeam1({
		extensions: [createExtension({ "lambda-microvm": adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "lambda-microvm", PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: config },
	});
	try {
		await settle();
		await body(h);
	} finally {
		await h.dispose();
	}
}

test("the status line shows the lambda-microvm Cost estimate, refreshed as the MicroVM runs", async () => {
	mock.timers.enable({ apis: ["Date", "setInterval"] });
	try {
		await session(lambdaMicrovmsMemoryDouble(), async (h) => {
			mock.timers.tick(HOUR);
			await settle();
			for (let i = 0; i < 20 && !/\$0\.13/.test(h.ui.statuses.get(STATUS_KEY) ?? ""); i++) await settle();
			// An hour on arm64: 3600 s × (1 vCPU + 2 GB) plus the start's snapshot read, about $0.129.
			assert.equal(h.ui.statuses.get(STATUS_KEY), "sbx · lambda-microvm · running · ~$0.13");
		});
	} finally {
		mock.timers.reset();
	}
});

test("without pricing:GetProducts the status line says `cost: needs pricing:GetProducts`, notified once", async () => {
	await session(lambdaMicrovmsMemoryDouble({ pricingDenied: true }), async (h) => {
		for (let i = 0; i < 20 && !/cost:/.test(h.ui.statuses.get(STATUS_KEY) ?? ""); i++) await settle();
		assert.equal(h.ui.statuses.get(STATUS_KEY), "sbx · lambda-microvm · running · cost: needs pricing:GetProducts");
		const warnings = h.ui.notifications.filter((n) => /pricing:GetProducts/.test(n.message));
		assert.equal(warnings.length, 1, h.ui.notifications.map((n) => n.message).join("\n"));
		assert.equal(warnings[0]!.type, "warning");
	});
});
