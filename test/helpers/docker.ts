// Docker adapter for slow tests: everything it creates carries a per-run label, removed by `cleanup`.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createDockerAdapter } from "../../src/adapters/docker.ts";

export const TEST_LABEL = "pi-sandboxed.test";

export function createTestDockerAdapter() {
	const run = randomUUID();
	const adapter = createDockerAdapter({ labels: { [TEST_LABEL]: run } });
	const filter = `label=${TEST_LABEL}=${run}`;
	const ids = (args: string[]) => execFileSync("docker", [...args, "-q", "--filter", filter], { encoding: "utf8" }).split("\n").filter(Boolean);
	return {
		adapter,
		/** Removes this run's containers and images (images that existed before the run are not labelled with it). */
		async cleanup() {
			const containers = ids(["ps", "-a"]);
			if (containers.length) execFileSync("docker", ["rm", "-f", ...containers], { stdio: "ignore" });
			const images = [...new Set(ids(["images"]))];
			if (images.length) execFileSync("docker", ["image", "rm", "-f", ...images], { stdio: "ignore" });
		},
	};
}
