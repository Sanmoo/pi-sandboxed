// Docker adapter for slow tests: everything it creates carries a per-run label, removed by `cleanup`.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createDockerAdapter, type DockerAdapterOptions } from "../../src/adapters/docker.ts";
import type { SandboxAdapter } from "../../src/adapter.ts";

export const TEST_LABEL = "pi-sandboxed.test";

/** `create` picks the adapter factory (e.g. `createDockerDindAdapter`). */
export function createTestDockerAdapter(create: (options: DockerAdapterOptions) => SandboxAdapter = createDockerAdapter) {
	const run = randomUUID();
	const adapter = create({ labels: { [TEST_LABEL]: run } });
	const filter = `label=${TEST_LABEL}=${run}`;
	const ids = (args: string[]) => execFileSync("docker", [...args, "-q", "--filter", filter], { encoding: "utf8" }).split("\n").filter(Boolean);
	return {
		adapter,
		/** Removes this run's containers (with their volumes) and images (images that existed before the run are not labelled with it). */
		async cleanup() {
			const containers = ids(["ps", "-a"]);
			if (containers.length) execFileSync("docker", ["rm", "-f", "-v", ...containers], { stdio: "ignore" });
			const images = [...new Set(ids(["images"]))];
			if (images.length) execFileSync("docker", ["image", "rm", "-f", ...images], { stdio: "ignore" });
		},
	};
}
