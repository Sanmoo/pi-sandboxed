// The lizard adapter against the real Lizard API: Seam 2 conformance suite plus a command longer than the native exec's
// 600 s ceiling. Opt-in and outside the gate (`npm run test:lizard`): it needs LIZARD_API_KEY and LIZARD_PROJECT_ID
// (LIZARD_REGION defaults to us-east-1), costs money and skips without them.
//
// It fits the trial (ADR-0014): one Small Sandbox runs at a time, and the build Sandbox takes that slot. The target
// therefore pauses the running Sandbox before each build and create, and resumes a Sandbox it paused when a test uses it
// again; a Sandbox a test stopped itself stays stopped. Starts beyond the trial's rate are retried after a wait.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "../../src/adapter.ts";
import { createLizardAdapter } from "../../src/adapters/lizard.ts";
import { createLizardClient, LizardApiError } from "../../src/adapters/lizard-api.ts";
import { outboxDir, packFiles, syncOutbox } from "../../src/agent-files.ts";
import { copyCheckout } from "../../src/checkout.ts";
import { checkContract } from "../../src/contract.ts";
import { BUILTIN_PYTHON_ENVIRONMENT, environmentKey } from "../../src/environment.ts";
import type { SandboxConnection } from "../../src/sandbox.ts";
import { remote } from "../../src/tools/remote.ts";
import { sandboxAdapterConformance } from "../helpers/adapter-conformance.ts";
import { tempDir } from "../helpers/temp.ts";

const key = process.env.LIZARD_API_KEY;
const projectId = process.env.LIZARD_PROJECT_ID;
if (!key || !projectId) {
	test("lizard adapter (real API)", { skip: "needs LIZARD_API_KEY and LIZARD_PROJECT_ID" }, () => {});
} else {
	// Only this run's Sandboxes are in the registry.
	process.env.PI_SBX_CONFIG_DIR = tempDir("config");
	const config = { projectId, region: process.env.LIZARD_REGION || "us-east-1" };
	const dockerfile = readFileSync(join(BUILTIN_PYTHON_ENVIRONMENT.dir, "Dockerfile"), "utf8");

	/** Retries a start the trial's rate refused (6 a minute). */
	const started = async <T>(start: () => Promise<T>): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await start();
			} catch (error) {
				const cause = (error as Error).cause ?? error;
				if (!(cause instanceof LizardApiError && cause.code === "SANDBOX_RATE_LIMITED") || attempt === 10) throw error;
				await new Promise((resolve) => setTimeout(resolve, Number(cause.body.retryAfterS ?? 20) * 1000));
			}
		}
	};

	/** The adapter of one run, under its own snapshot prefix, one Small Sandbox running at a time; cleanup removes all. */
	const target = () => {
		const snapshotPrefix = `pi-sbx-test-${randomUUID().slice(0, 8)}-`;
		const inner = createLizardAdapter({ config: () => config, snapshotPrefix });
		const live = new Set<string>();
		const parked = new Set<string>();
		let active: string | undefined;
		const park = async () => {
			if (!active) return;
			await inner.stop(active);
			parked.add(active);
			active = undefined;
		};
		const use = async (id: string) => {
			if (!parked.has(id)) return;
			await park();
			await inner.resume(id);
			parked.delete(id);
			active = id;
		};
		const adapter: SandboxAdapter = {
			...inner,
			async ensureImage(...args) {
				await park();
				return started(() => inner.ensureImage(...args));
			},
			async create(image) {
				await park();
				const id = await started(() => inner.create(image));
				live.add(id);
				active = id;
				return id;
			},
			async stop(id) {
				await inner.stop(id);
				if (active === id) active = undefined;
			},
			async resume(id) {
				await park();
				await inner.resume(id);
				active = id;
			},
			async destroy(id) {
				await inner.destroy(id);
				live.delete(id);
				parked.delete(id);
				if (active === id) active = undefined;
			},
			async exec(id, ...args) {
				await use(id);
				return inner.exec(id, ...args);
			},
			async send(id, ...args) {
				await use(id);
				return inner.send(id, ...args);
			},
			async receive(id, ...args) {
				await use(id);
				return inner.receive(id, ...args);
			},
		};
		return {
			adapter,
			dockerfile,
			async cleanup() {
				for (const id of live) await inner.destroy(id).catch(() => {});
				const client = createLizardClient(key);
				for (const snapshot of await client.listSnapshots(projectId)) {
					if (snapshot.name.startsWith(snapshotPrefix)) await client.deleteSnapshot(snapshot.id).catch(() => {});
				}
			},
		};
	};

	sandboxAdapterConformance(target);

	test("lizard: the root is a mount point, after create and after resume (bwrap needs it)", { timeout: 20 * 60_000 }, async () => {
		const t = target();
		try {
			const env = BUILTIN_PYTHON_ENVIRONMENT;
			const id = await t.adapter.create(await t.adapter.ensureImage(env, environmentKey(env, "lizard"), () => {}));
			const rootMounts = async () => {
				let out = "";
				await t.adapter.exec(id, `awk '$5 == "/"' /proc/self/mountinfo | wc -l; mountpoint -q /proc && mountpoint -q /dev && echo ok`, { cwd: "/workspace", onData: (d) => (out += d) });
				return out.replace(/ /g, "");
			};
			assert.equal(await rootMounts(), "1\nok\n");
			await t.adapter.stop(id);
			await t.adapter.resume(id);
			assert.equal(await rootMounts(), "1\nok\n");
		} finally {
			await t.cleanup();
		}
	});

	test("lizard: commands create user namespaces, after create and after resume, in an image without umount", { timeout: 20 * 60_000 }, async () => {
		const t = target();
		try {
			const env = { dir: tempDir("userns-environment") };
			writeFileSync(
				join(env.dir, "Dockerfile"),
				'FROM debian:bookworm-slim\nRUN apt-get update && apt-get install -y python3 bubblewrap && rm "$(command -v umount)"\n',
			);
			const id = await t.adapter.create(await t.adapter.ensureImage(env, environmentKey(env, "lizard"), () => {}));
			const check = async () => {
				let out = "";
				const { exitCode } = await t.adapter.exec(
					id,
					"set -ex; ! command -v umount; test ! -e /.old; unshare -U true; bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev true",
					{ cwd: "/workspace", onData: (d) => (out += d) },
				);
				assert.equal(exitCode, 0, out);
			};
			await check();
			await t.adapter.stop(id);
			await t.adapter.resume(id);
			await check();
		} finally {
			await t.cleanup();
		}
	});

	/** Builds the image of `dockerfileText` and gives a new Sandbox of it to `use`, with a command runner in /workspace. */
	const withSandbox = async (dockerfileText: string, use: (sandbox: { adapter: SandboxAdapter; id: string; run: (command: string) => Promise<string> }) => Promise<void>) => {
		const t = target();
		try {
			const env = { dir: tempDir("user-environment") };
			writeFileSync(join(env.dir, "Dockerfile"), dockerfileText);
			const id = await t.adapter.create(await t.adapter.ensureImage(env, environmentKey(env, "lizard"), () => {}));
			/** The command's output, then `exit <code>` unless it is 0. */
			const run = async (command: string) => {
				let out = "";
				const { exitCode } = await t.adapter.exec(id, command, { cwd: "/workspace", onData: (d) => (out += d) });
				return exitCode === 0 ? out : `${out}exit ${exitCode}\n`;
			};
			await use({ adapter: t.adapter, id, run });
		} finally {
			await t.cleanup();
		}
	};

	test("lizard: with USER node, commands, the checkout, the file tools and copied host paths are node's, after create and after resume", { timeout: 20 * 60_000 }, async () => {
		const repo = tempDir("user-repo");
		const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Test User");
		git("config", "user.email", "test@example.com");
		writeFileSync(join(repo, "a.txt"), "a\n");
		git("add", ".");
		git("commit", "-q", "-m", "first");
		// A host directory copied to its own absolute path, as the prompted skills are.
		const skill = join(tempDir("user-skill"), "skill");
		mkdirSync(skill);
		writeFileSync(join(skill, "SKILL.md"), "skill\n");

		await withSandbox("FROM node:22-bookworm-slim\nRUN apt-get update && apt-get install -y git python3\nUSER node\n", async ({ adapter, id, run }) => {
			await checkContract(adapter, id);
			await copyCheckout(adapter, id, { cwd: repo, postCopy: ["id -un > /tmp/post-copy"] }, () => {});
			assert.equal(await run('id -un; echo "$HOME"; cat /tmp/post-copy'), "node\n/home/node\nnode\n");
			assert.match(await run("touch /etc/x"), /Permission denied\n?exit 1/);
			assert.equal(await run("git status --porcelain 2>&1; stat -c %U . a.txt .git"), "node\nnode\nnode\n");
			assert.equal(await run("echo reopened > /dev/stderr"), "reopened\n");

			const files = remote({ run: (_ctx, operation) => operation(adapter, id) } as SandboxConnection, {} as ExtensionContext);
			await files.writeFile("/workspace/note.txt", "written");
			await files.writeFile("/workspace/a.txt", "edited\n");
			assert.equal(await run("cat note.txt a.txt; stat -c %U note.txt a.txt"), "writtenedited\nnode\nnode\n");
			await assert.rejects(files.writeFile("/etc/x", "no"), /Permission denied/);
			// find exits 1 on the directories node cannot read (/etc/ssl/private).
			assert.equal(await run("find /etc /tmp -name '.pi-sbx-write-*' 2>/dev/null || true"), "");
			assert.equal(await run("git add . && git commit -qm second && git log -1 --format=%an"), "Test User\n");

			await adapter.send(id, spawn("tar", ["-c", "-C", "/", "-f", "-", relative("/", skill)]).stdout, "/");
			assert.equal(await run(`stat -c %U ${skill} ${dirname(skill)} ${skill}/SKILL.md /tmp`), "node\nnode\nnode\nroot\n");

			// A Sandboxed subagent's /outbox, made by the pack of its `files`, is the user's too, and comes back.
			const cache = process.env.XDG_CACHE_HOME;
			process.env.XDG_CACHE_HOME = tempDir("user-cache");
			try {
				const pack = await packFiles([join(skill, "SKILL.md")]);
				await adapter.send(id, createReadStream(pack.archive), "/");
				assert.equal(await run("stat -c %U /outbox && mkdir /outbox/d && echo x > /outbox/d/x && echo ok"), "node\nok\n");
				const access = { run: (_ctx: unknown, operation: (a: typeof adapter, i: string) => unknown) => operation(adapter, id) } as unknown as SandboxConnection;
				await syncOutbox(access, { ui: { notify: () => {} } } as unknown as ExtensionContext, "remote", undefined, new AbortController().signal);
				assert.equal(readFileSync(join(outboxDir("remote"), "d/x"), "utf8"), "x\n");
			} finally {
				if (cache === undefined) delete process.env.XDG_CACHE_HOME;
				else process.env.XDG_CACHE_HOME = cache;
			}

			await adapter.stop(id);
			await adapter.resume(id);
			assert.equal(await run("id -un"), "node\n");
		});
	});

	test("lizard: a USER the image lacks fails the build, naming it", { timeout: 20 * 60_000 }, async () => {
		await assert.rejects(withSandbox(`${dockerfile}\nUSER fulano\n`, async () => {}), /no user fulano/);
	});

	test("lizard: a USER uid without a passwd entry runs with group 0 and HOME /", { timeout: 20 * 60_000 }, async () => {
		await withSandbox(`${dockerfile}\nUSER 12345\n`, async ({ run }) => assert.equal(await run('id -u; id -g; echo "$HOME"'), "12345\n0\n/\n"));
	});

	test("lizard: the built-in image, without a USER, runs as root", { timeout: 20 * 60_000 }, async () => {
		await withSandbox(dockerfile, async ({ run }) => assert.equal(await run("id -u"), "0\n"));
	});

	test("lizard: a silent command longer than the native exec's 600 s ends normally through the runner", { timeout: 20 * 60_000 }, async () => {
		const t = target();
		try {
			const env = BUILTIN_PYTHON_ENVIRONMENT;
			const id = await t.adapter.create(await t.adapter.ensureImage(env, environmentKey(env, "lizard"), () => {}));
			let out = "";
			const { exitCode } = await t.adapter.exec(id, "sleep 620; echo done", { cwd: "/workspace", onData: (d) => (out += d) });
			assert.deepEqual({ exitCode, out }, { exitCode: 0, out: "done\n" });
		} finally {
			await t.cleanup();
		}
	});
}
