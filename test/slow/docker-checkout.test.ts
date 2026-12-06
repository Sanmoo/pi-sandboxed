// The checkout copy (#9) against the real docker adapter and the built-in environment.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { startSeam1 } from "../helpers/seam1.ts";

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

test("docker: a new Sandbox gets the checkout, carry paths and the post-copy command", async () => {
	const configDir = githubConfigDir(TOKEN, "app");
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ carry: [".codegraph"], postCopy: "touch post-copy-ran" }));
	const h = await startSeam1({
		extensions: [createExtension({ docker: docker.adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker", PI_SBX_CONFIG_DIR: configDir, PI_SBX_DEPTH: "2" },
		prepare: makeRepo,
	});
	try {
		const result = await h.callTool("bash", {
			command:
				"git log --format=%s; git branch --show-current; git rev-parse refs/pi-sbx/synced/feat; git status --porcelain; " +
				"ls -A; [ ! -e /tmp/pi-sbx-checkout ] || echo staging left",
		});
		assert.equal(result.isError, false, result.text);
		const head = git(h.cwd, "rev-parse", "HEAD");
		assert.equal(
			result.text.trim(),
			[
				"three",
				"two",
				"feat",
				head,
				" M a.txt",
				" M b.txt",
				" D gone.txt",
				'?? "new dir/"',
				"?? post-copy-ran",
				".codegraph",
				".git",
				".gitignore",
				"a.txt",
				"b.txt",
				"c.txt",
				"new dir",
				"post-copy-ran",
			].join("\n"),
		);
	} finally {
		await h.dispose();
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
});
