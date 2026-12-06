// The per-turn commit sync (#10) against the real docker adapter, from a shallow (--depth) copy.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { startSeam1 } from "../helpers/seam1.ts";

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

test("docker: a turn's commit lands in sbx/<session>/<branch>", async () => {
	const h = await startSeam1({
		extensions: [createExtension({ docker: docker.adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN, "app"), PI_SBX_DEPTH: "1" },
		prepare: makeRepo,
	});
	try {
		const result = await h.callTool("bash", {
			command: "git add -A && git -c user.name=a -c user.email=a@a commit -qm four && git rev-parse HEAD",
		});
		assert.equal(result.isError, false, result.text);
		const ref = `sbx/${h.session.sessionManager.getSessionId()}/feat`;
		assert.equal(git(h.cwd, "rev-parse", ref), result.text.trim());
		assert.equal(git(h.cwd, "log", "--format=%s", "-2", ref), "four\nthree");
		assert.deepEqual(h.ui.notifications.filter((n) => n.type === "warning"), []);
	} finally {
		await h.dispose();
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
});
