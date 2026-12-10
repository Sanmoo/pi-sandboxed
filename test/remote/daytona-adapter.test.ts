// The daytona adapter against the real Daytona API: Seam 2 conformance suite plus dockerd. Opt-in and outside the
// gate (`npm run test:daytona`): it needs a Daytona API key (DAYTONA_API_KEY or the user's key file), costs money and
// skips without the key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Daytona } from "@daytona/sdk";
import { createDaytonaAdapter, daytonaApiKey } from "../../src/adapters/daytona.ts";
import { BUILTIN_DOCKERD_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { tempDir } from "../helpers/temp.ts";

// Read before the config dir is replaced below, so the user's key file still counts.
const key = daytonaApiKey();
if (key) process.env.DAYTONA_API_KEY = key;
if (!key) {
	test("daytona adapter (real API)", { skip: "no Daytona API key (DAYTONA_API_KEY or key file)" }, () => {});
} else {
	// The default idle interval, not the user's config.
	process.env.PI_SBX_CONFIG_DIR = tempDir("config");
	const dockerfile = readFileSync(join(BUILTIN_DOCKERD_ENVIRONMENT.dir, "Dockerfile"), "utf8");
	/** Every Sandbox and image of this run, removed by cleanup. */
	const target = () => {
		const run = randomUUID();
		const adapter = createDaytonaAdapter({ labels: { "pi-sandboxed.test": run } });
		const images = new Set<string>();
		const ensureImage = adapter.ensureImage;
		adapter.ensureImage = async (...args) => {
			const name = await ensureImage(...args);
			images.add(name);
			return name;
		};
		return {
			adapter,
			run,
			dockerfile,
			async cleanup() {
				for (const { id } of await adapter.list()) await adapter.destroy(id).catch(() => {});
				const daytona = new Daytona({ apiKey: process.env.DAYTONA_API_KEY }).v2;
				for (const name of images) await daytona.images.delete(name).catch(() => {});
			},
		};
	};

	sandboxAdapterConformance(target);

	test("daytona: idle stop is armed at create, the heartbeat goes through, and dockerd runs after create and after stop and resume", async () => {
		const t = target();
		try {
			// A copy unique to this run, so cleanup never deletes an image the user's sessions reuse.
			const env = { dir: tempDir("daytona-env") };
			writeFileSync(join(env.dir, "Dockerfile"), `${dockerfile}\n# run ${randomUUID()}\n`);
			const name = await t.adapter.ensureImage(env, environmentKey(env, "daytona"), () => {});
			const built = Date.now();
			const id = await t.adapter.create(name);
			// prune (#101) relies on both: updatedAt moves when the build turns ready, and search shows each Sandbox's image.
			const daytona = new Daytona({ apiKey: process.env.DAYTONA_API_KEY }).v2;
			const image = await daytona.images.get(name);
			// Within a minute of the build's end (clock skew), not at its start: a long build counts from when it turned ready.
			assert.ok(Date.parse(image.updatedAt) > built - 60_000, `updatedAt ${image.updatedAt} moved when the image turned ready`);
			const dockerInfo = () => t.adapter.exec(id, "docker info >/dev/null", { cwd: "/" });
			assert.deepEqual(await dockerInfo(), { exitCode: 0 });
			const sandbox = await daytona.get(id);
			assert.equal(sandbox.lifecyclePolicy?.idleExpirySeconds, 600);
			assert.equal(sandbox.lifecyclePolicy?.onIdleTimeout, "stop");
			assert.equal(sandbox.lifecyclePolicy?.onTimeout, "stop");
			const warnings: string[] = [];
			const release = t.adapter.keepAlive!(id, (message) => warnings.push(message));
			// The first beat runs at once; give it time to reach the API.
			await new Promise((resolve) => setTimeout(resolve, 10_000));
			release();
			assert.deepEqual(warnings, []);
			await sandbox.refreshData();
			assert.equal(sandbox.lifecyclePolicy?.lastActivitySource, "api", "the heartbeat reset the idle timer");
			// Search lags behind create; the 10 s above give it time.
			const found = [];
			for await (const s of daytona.searchIter({ labels: { "pi-sandboxed.test": t.run } })) found.push(s.image?.id);
			assert.deepEqual(found, [image.id], "search shows the image each Sandbox was created from");
			await t.adapter.stop(id);
			await t.adapter.resume(id);
			assert.deepEqual(await dockerInfo(), { exitCode: 0 });
		} finally {
			await t.cleanup();
		}
	});
}
