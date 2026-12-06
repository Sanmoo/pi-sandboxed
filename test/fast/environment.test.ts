import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_DOCKERD_ENVIRONMENT, BUILTIN_ENVIRONMENT, BUILTIN_PYTHON_ENVIRONMENT, environmentKey, fallbackEnvironment } from "../../src/environment.ts";
import { tempDir } from "../helpers/temp.ts";

function environmentDir(files: Record<string, string>) {
	const dir = tempDir("env");
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return { dir };
}

test("the Environment key depends on file paths, contents and the adapter, not on the directory", () => {
	const files = { Dockerfile: "FROM alpine", "scripts/setup.sh": "echo hi" };
	const key = environmentKey(environmentDir(files), "docker");
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.equal(environmentKey(environmentDir(files), "docker"), key, "same files elsewhere, same key");
	assert.notEqual(environmentKey(environmentDir(files), "docker-dind"), key, "adapter is part of the key");
	assert.notEqual(environmentKey(environmentDir({ ...files, "scripts/setup.sh": "echo bye" }), "docker"), key);
	assert.notEqual(environmentKey(environmentDir({ ...files, "extra.txt": "" }), "docker"), key);
	assert.notEqual(
		environmentKey(environmentDir({ Dockerfile: "FROM alpine", "scripts/setup2.sh": "echo hi" }), "docker"),
		key,
		"a renamed file changes the key",
	);
});

test("the built-in environment ships a Dockerfile", () => {
	assert.ok(existsSync(join(BUILTIN_ENVIRONMENT.dir, "Dockerfile")));
});

test("adapters needing dockerd get their own built-in environment, so they work on first use", () => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("config"); // no user default environment
	assert.deepEqual(fallbackEnvironment(), { environment: BUILTIN_ENVIRONMENT, source: "built-in" });
	assert.deepEqual(fallbackEnvironment(["dockerd"]), { environment: BUILTIN_DOCKERD_ENVIRONMENT, source: "built-in" });
	assert.match(readFileSync(join(BUILTIN_DOCKERD_ENVIRONMENT.dir, "Dockerfile"), "utf8"), /\bdocker\b/);
});

test("adapters needing python3 (lambda-microvm) get a built-in environment with it", () => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("config"); // no user default environment
	assert.deepEqual(fallbackEnvironment(["python3"]), { environment: BUILTIN_PYTHON_ENVIRONMENT, source: "built-in" });
	assert.match(readFileSync(join(BUILTIN_PYTHON_ENVIRONMENT.dir, "Dockerfile"), "utf8"), /\bpython3\b/);
});
