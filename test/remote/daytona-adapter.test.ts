// The daytona adapter against the real Daytona API: Seam 2 conformance suite plus dockerd. Opt-in and outside the
// gate (`npm run test:daytona`): it needs DAYTONA_API_KEY, costs money and skips without the key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Daytona } from "@daytonaio/sdk";
import { createDaytonaAdapter } from "../../src/adapters/daytona.ts";
import { BUILTIN_DOCKERD_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { tempDir } from "../helpers/temp.ts";

if (!process.env.DAYTONA_API_KEY) {
	test("daytona adapter (real API)", { skip: "DAYTONA_API_KEY is not set" }, () => {});
} else {
	const dockerfile = readFileSync(join(BUILTIN_DOCKERD_ENVIRONMENT.dir, "Dockerfile"), "utf8");
	/** Every Sandbox and snapshot of this run, removed by cleanup. */
	const target = () => {
		const run = randomUUID();
		const adapter = createDaytonaAdapter({ labels: { "pi-sandboxed.test": run } });
		const snapshots = new Set<string>();
		const ensureImage = adapter.ensureImage;
		adapter.ensureImage = async (...args) => {
			const name = await ensureImage(...args);
			snapshots.add(name);
			return name;
		};
		return {
			adapter,
			dockerfile,
			async cleanup() {
				for (const { id } of await adapter.list()) await adapter.destroy(id).catch(() => {});
				const daytona = new Daytona({ apiKey: process.env.DAYTONA_API_KEY });
				for (const name of snapshots) await daytona.snapshot.delete(name).catch(() => {});
			},
		};
	};

	sandboxAdapterConformance(target);

	test("daytona: dockerd runs after create and after stop and resume", async () => {
		const t = target();
		try {
			// A copy unique to this run, so cleanup never deletes a snapshot the user's sessions reuse.
			const env = { dir: tempDir("daytona-env") };
			writeFileSync(join(env.dir, "Dockerfile"), `${dockerfile}\n# run ${randomUUID()}\n`);
			const id = await t.adapter.create(await t.adapter.ensureImage(env, environmentKey(env, "daytona"), () => {}));
			const dockerInfo = () => t.adapter.exec(id, "docker info >/dev/null", { cwd: "/" });
			assert.deepEqual(await dockerInfo(), { exitCode: 0 });
			await t.adapter.stop(id);
			await t.adapter.resume(id);
			assert.deepEqual(await dockerInfo(), { exitCode: 0 });
		} finally {
			await t.cleanup();
		}
	});
}
