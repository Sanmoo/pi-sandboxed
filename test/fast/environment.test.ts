import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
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
