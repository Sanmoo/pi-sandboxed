// The project's Sandbox environment (#8) against the real docker adapter, through a Seam 1 session.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { SandboxAdapter } from "../../src/adapter.ts";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTestDockerAdapter } from "../helpers/docker.ts";

const docker = createTestDockerAdapter();
after(() => docker.cleanup());

/** Opens a session whose cwd holds `files` and a single profile building `.pi-sbx/env/`; the run id keeps every Environment key fresh. */
async function withProject(
	files: Record<string, string>,
	body: (h: Seam1) => Promise<void>,
	{ adapter = docker.adapter, env = {} }: { adapter?: SandboxAdapter; env?: Record<string, string> } = {},
) {
	const h = await startSeam1({
		extensions: [createExtension({ docker: adapter })],
		env: { PI_SBX: "1", ...env },
		files: { ".pi-sbx/config.json": JSON.stringify({ profiles: { env: { adapter: "docker", environment: "env" } } }), ".pi-sbx/env/run-id": runId, ...files },
	});
	try {
		await body(h);
	} finally {
		await h.dispose();
		for (const { id } of await docker.adapter.list()) await docker.adapter.destroy(id);
	}
}

const runId = randomUUID();
const CONTRACT_IMAGE = "FROM alpine:3.22\nRUN apk add --no-cache bash git\n";
const log = (h: Seam1) => h.ui.notifications.map((n) => n.message).join("\n");

test("docker: the profile's .pi-sbx/<environment>/ is built as the build context, and only it", async () => {
	const files = {
		".pi-sbx/env/Dockerfile": `${CONTRACT_IMAGE}COPY . /context/\n`,
		".pi-sbx/env/tool.sh": "echo from-project",
		"secret.txt": "host secret",
	};
	await withProject(files, async (h) => {
		const result = await h.callTool("bash", { command: "ls -A /context | sort | tr '\\n' ' '; sh /context/tool.sh" });
		assert.equal(result.isError, false, `${result.text}\n${log(h)}`);
		assert.equal(result.text.trim(), "Dockerfile run-id tool.sh from-project");
		assert.match(log(h), /#\d+ \[\d\/\d\] RUN apk add/, "build steps are logged");
		assert.match(log(h), /contract: ok/);
	});
});

test("docker: PI_SBX_REBUILD=1 builds the same environment again", async () => {
	const files = { ".pi-sbx/env/Dockerfile": `${CONTRACT_IMAGE}RUN cat /proc/sys/kernel/random/uuid > /built-at\n` };
	const builtAt = async (env?: Record<string, string>) => {
		let out = "";
		await withProject(files, async (h) => void (out = (await h.callTool("bash", { command: "cat /built-at" })).text), { env });
		return out;
	};
	const first = await builtAt();
	assert.equal(await builtAt(), first, "an existing image is reused");
	assert.notEqual(await builtAt({ PI_SBX_REBUILD: "1" }), first);
});

test("docker: an environment missing Contract tools refuses to open, listing them all", async () => {
	const dind = { ...docker.adapter, contract: ["dockerd"] };
	const files = { ".pi-sbx/env/Dockerfile": "FROM alpine:3.22\nRUN apk add --no-cache bash\n" };
	await withProject(
		files,
		async (h) => {
			assert.match(log(h), /contract: failed: .*missing: git, dockerd$/m);
			assert.equal(h.shutdowns(), 1, "the session does not open");
			await assert.rejects(h.userBash("echo hi"), /Sandbox unreachable/);
			assert.deepEqual(await docker.adapter.list(), [], "the failed Sandbox is removed");
		},
		{ adapter: dind },
	);

	await withProject({ ".pi-sbx/env/Dockerfile": "FROM alpine:3.22\n" }, async (h) => {
		assert.match(log(h), /contract: failed: .*missing: sh or bash/m);
	});
});

test("docker: a failed build shows the failing step's output, and the next session builds again", async () => {
	const files = { ".pi-sbx/env/Dockerfile": `${CONTRACT_IMAGE}RUN echo "broken ${runId}" && exit 3\n` };
	for (let attempt = 0; attempt < 2; attempt++) {
		await withProject(files, async (h) => {
			assert.match(log(h), new RegExp(`image: failed: [^]*broken ${runId}`));
			assert.match(log(h), /image: building/, `attempt ${attempt} builds`);
			assert.equal(h.shutdowns(), 1, "the session does not open");
			await assert.rejects(h.userBash("echo hi"), /Sandbox unreachable/);
		});
	}
});
