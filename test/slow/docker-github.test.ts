// The GitHub credential (#14) against the real docker adapter and the built-in environment.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";
import { githubConfigDir, initCheckout, TOKEN } from "../helpers/github.ts";
import { startSeam1 } from "../helpers/seam1.ts";

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

test("docker: git authenticates with the injected token through the credential helper; no Sandbox file holds it", async () => {
	const configDir = githubConfigDir(TOKEN);
	const h = await startSeam1({
		extensions: [createExtension({ docker: docker.adapter })],
		prepare: (cwd) => initCheckout(cwd),
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker", PI_SBX_CONFIG_DIR: configDir },
	});
	try {
		assert.ok(h.ui.notifications.some((n) => /github: token for acme\/widget/.test(n.message)));
		const fill = await h.callTool("bash", {
			command: "printf 'protocol=https\\nhost=github.com\\npath=acme/widget.git\\n\\n' | git credential fill",
		});
		assert.match(fill.text, new RegExp(`^username=x-access-token\npassword=${TOKEN}$`, "m"));

		// "$GH_TOKEN" keeps the token out of the command line; /proc holds every process's environment.
		const grep = await h.callTool("bash", {
			command: 'grep -rlsF "$GH_TOKEN" / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev; echo "exit=$?"',
		});
		assert.equal(grep.text.trim(), "exit=1", `no Sandbox file holds the token:\n${grep.text}`);
		assert.deepEqual(h.networkAttempts, []);
	} finally {
		await h.dispose();
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
});
