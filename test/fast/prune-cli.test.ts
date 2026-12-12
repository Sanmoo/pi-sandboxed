// `pi-sbx prune --adapter <name>...`: which adapters prune looks at, and the errors of a name it cannot use.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { main, pruneAdapters } from "../../src/cli.ts";
import { tempDir } from "../helpers/temp.ts";

let config: string;
beforeEach(() => {
	config = tempDir("prune-cli-config");
	process.env.PI_SBX_CONFIG_DIR = config;
	delete process.env.DAYTONA_API_KEY;
	delete process.env.LIZARD_API_KEY;
});

test("without --adapter, every adapter reachable from this machine; unconfigured ones are left out", () => {
	assert.deepEqual(Object.keys(pruneAdapters([])), ["docker", "docker-dind"]);
	process.env.DAYTONA_API_KEY = "key";
	assert.deepEqual(Object.keys(pruneAdapters([])), ["docker", "docker-dind", "daytona"]);
});

test("--adapter keeps only the adapters named, each once, by exact name", () => {
	assert.deepEqual(Object.keys(pruneAdapters(["docker"])), ["docker"], "docker-dind is another adapter");
	assert.deepEqual(Object.keys(pruneAdapters(["docker-dind", "docker", "docker"])), ["docker-dind", "docker"]);
});

test("a name that is no adapter, or an unavailable one, is an error naming what is wrong", () => {
	assert.throws(() => pruneAdapters(["dockr"]), /unknown adapter "dockr"; expected one of: docker, docker-dind, daytona/);
	assert.throws(() => pruneAdapters(["docker", "daytona"]), /adapter daytona is unavailable \(no Daytona API key/);
	assert.throws(() => pruneAdapters(["lambda-microvm"]), /lambda-microvm is unavailable \(not set up: run pi-sbx lambda-microvm-setup\)/);
	assert.throws(() => pruneAdapters(["lizard"]), /lizard is unavailable \(not set up: run pi-sbx lizard-setup\)/);
	writeFileSync(join(config, "config.json"), JSON.stringify({ lizard: { projectId: "p", region: "us-east-1" } }));
	assert.throws(() => pruneAdapters(["lizard"]), /lizard is unavailable \(no Lizard API key/);
});

test("prune's arguments: --adapter needs a value, and the errors come before any listing", async () => {
	await assert.rejects(main(["prune", "--adapter"]), /--adapter needs a value; usage: pi-sbx prune \[--adapter <name>\]/);
	await assert.rejects(main(["prune", "--adapter=dockr", "--yes"]), /unknown adapter "dockr"/);
	await assert.rejects(main(["prune", "--adapter", "docker", "--all", "sbx-1"]), /either --all or Sandbox ids/);
	await assert.rejects(main(["prune", "--adapter", "docker", "--force"]), /unknown option --force/);
	await assert.rejects(main(["prune", "--no-images", "--all", "sbx-1"]), /either --all or Sandbox ids/, "--no-images is an option");
});
