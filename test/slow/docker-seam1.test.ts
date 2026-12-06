// The Seam 1 tracer scenarios against the real docker adapter and the built-in environment.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { getDocsPath } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import { prune } from "../../src/prune.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";
import { skillsHome, writeSkill } from "../helpers/skills.ts";
import { tempDir } from "../helpers/temp.ts";

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

async function withSession(env: Record<string, string>, body: (h: Seam1) => Promise<void>) {
	const h = await startSeam1({
		extensions: [createExtension({ docker: docker.adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker", ...env },
	});
	try {
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
		// Shutdown only stops the container; each scenario removes its own.
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
}

const sandboxId = async () => {
	const sandboxes = await docker.adapter.list();
	assert.equal(sandboxes.length, 1, "one Sandbox per session");
	return sandboxes[0]!.id;
};

test("docker: bash runs in a container built from the built-in environment, with setup log lines", async () => {
	await withSession({}, async (h) => {
		const log = h.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => /image: pi-sbx:[0-9a-f]{64}$/.test(line)), log.join("\n"));
		assert.match(log.at(-1)!, /ready in/);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · docker · running");

		const result = await h.callTool("bash", { command: "pwd; cat /etc/alpine-release > /dev/null && echo alpine; echo sbx > marker" });
		assert.equal(result.isError, false);
		assert.match(result.text, /^\/workspace\nalpine\n/);
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing written on the host cwd");
		let out = "";
		await docker.adapter.exec(await sandboxId(), "cat marker", { cwd: "/workspace", onData: (d) => (out += d) });
		assert.equal(out, "sbx\n");
	});
});

test("docker: bash does not forward the host environment, only PI_* session variables", async () => {
	await withSession({ HOST_SECRET: "leak" }, async (h) => {
		const result = await h.callTool("bash", { command: 'echo "secret=$HOST_SECRET id=${PI_SESSION_ID:+set}"' });
		assert.match(result.text, /secret= id=set/);
	});
});

test("docker: a stopped container makes bash fail closed", async () => {
	await withSession({}, async (h) => {
		await docker.adapter.stop(await sandboxId());
		const result = await h.callTool("bash", { command: "echo host > marker" });
		assert.equal(result.isError, true);
		assert.match(result.text, /Sandbox unreachable.*Nothing was run on the host/s);
		assert.equal(existsSync(join(h.cwd, "marker")), false);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · docker · unreachable");
	});
});

test("docker: a bash timeout is reported as a timeout and the Sandbox stays running", async () => {
	await withSession({}, async (h) => {
		const result = await h.callTool("bash", { command: "sleep 5", timeout: 0.5 });
		assert.equal(result.isError, true);
		assert.match(result.text, /timed out after 0.5 seconds/);
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · docker · running");
		const after = await h.callTool("bash", { command: "echo alive" });
		assert.equal(after.text.trim(), "alive");
	});
});

test("docker: quitting stops the container and resuming the session reattaches it with installed tools kept", async () => {
	const open = (sessionFile?: string) =>
		startSeam1({
			extensions: [createExtension({ docker: docker.adapter })],
			env: { PI_SBX: "1", PI_SBX_ADAPTER: "docker" },
			persist: true,
			sessionFile,
		});
	const first = await open();
	try {
		const r = await first.callTool("bash", { command: "printf '#!/bin/sh\\necho installed\\n' > /usr/local/bin/mytool && chmod +x /usr/local/bin/mytool && echo kept > notes" });
		assert.equal(r.isError, false, r.text);
	} finally {
		await first.dispose();
	}
	const [stopped] = await docker.adapter.list();
	assert.equal(stopped?.state, "stopped");

	const second = await open(first.sessionFile);
	try {
		const log = second.ui.notifications.map((n) => n.message);
		assert.ok(log.some((line) => line.includes(`reattached ${stopped!.id}`)), log.join("\n"));
		assert.ok(!log.some((line) => /image/.test(line)), log.join("\n"));
		const r = await second.callTool("bash", { command: "mytool; cat notes" });
		assert.equal(r.text, "installed\nkept\n");
	} finally {
		await second.dispose();
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
});

test("docker: prune removes stopped containers and keeps running ones", async () => {
	const image = await docker.adapter.ensureImage({ dir: join(import.meta.dirname, "../../environment") }, "prune-test", () => {});
	const running = await docker.adapter.create(image);
	const stopped = await docker.adapter.create(image);
	await docker.adapter.stop(stopped);
	try {
		const lines: string[] = [];
		process.env.PI_SBX_CONFIG_DIR = tempDir("config");
		assert.equal(await prune({ docker: docker.adapter }, { all: true, yes: true }, (line) => lines.push(line)), 0);
		assert.deepEqual(lines.slice(-1), [`docker: ${stopped}: removed`]);
		assert.deepEqual(await docker.adapter.list(), [{ id: running, state: "running" }]);
	} finally {
		await docker.adapter.destroy(running);
	}
});

test("docker: a loaded skill and Pi's docs are readable in the container at their host paths", async () => {
	const { home, skills } = skillsHome();
	const skill = writeSkill(skills, "plain");
	await withSession({ HOME: home }, async (h) => {
		const read = await h.callTool("read", { path: join(skill, "SKILL.md") });
		assert.equal(read.isError, false, read.text);
		assert.match(read.text, /# plain/);
		const script = await h.callTool("bash", { command: `bash ${join(skill, "scripts", "run.sh")}` });
		assert.equal(script.text.trim(), "ran plain");
		const docs = await h.callTool("read", { path: join(getDocsPath(), "extensions.md") });
		assert.equal(docs.isError, false, docs.text);
	});
});
