// Seam 1: the Sandbox's new commits come back to the user's repository after every turn (#10).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { deleteEntry, readEntry } from "../../src/registry.ts";
import { git, makeRepo } from "../helpers/git-repo.ts";
import { githubConfigDir, TOKEN } from "../helpers/github.ts";
import { startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const commit = (message: string) =>
	`echo ${message} > ${message}.txt && git add . && git -c user.name=a -c user.email=a@a commit -qm ${message}`;

/** Prerequisite commits named in a bundle's header (the commits the receiver must already have). */
const prerequisites = (bundle: string) =>
	readFileSync(bundle, "latin1")
		.split("\n\n")[0]
		.split("\n")
		.filter((line) => line.startsWith("-"))
		.map((line) => line.slice(1, 41));

test("each turn's new commits land in sbx/<session>/<branch>, incrementally, leaving the checkout alone", async () => {
	const adapter = createTempDirAdapter();
	const bundles: string[] = [];
	const receive = adapter.receive;
	adapter.receive = async (id, source) => {
		const copy = join(tempDir("bundle"), "sync.bundle");
		copyFileSync(adapter.hostPath(id, source), copy);
		bundles.push(copy);
		return receive(id, source);
	};
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN, "app") },
		prepare: makeRepo,
	});
	try {
		const ref = `sbx/${h.session.sessionManager.getSessionId()}/feat`;
		const hostHead = git(h.cwd, "rev-parse", "HEAD");
		const status = git(h.cwd, "status", "--porcelain");
		const branches = git(h.cwd, "for-each-ref", "refs/heads");

		await h.callTool("bash", { command: "echo nothing to commit" });
		assert.equal(bundles.length, 0, "no new commits, nothing transferred");
		assert.equal(git(h.cwd, "for-each-ref", "refs/sbx"), "");

		await h.callTool("bash", { command: `${commit("four")} && ${commit("five")}` });
		const ws = adapter.hostPath("sbx-1", "workspace");
		const five = git(ws, "rev-parse", "HEAD");
		assert.equal(git(h.cwd, "rev-parse", ref), five, "the session ref points at the Sandbox's new commit");
		assert.equal(git(h.cwd, "log", "--format=%s", "-2", ref), "five\nfour");
		assert.equal(bundles.length, 1);
		assert.deepEqual(prerequisites(bundles[0]), [hostHead], "only commits after the copy are sent");

		await h.callTool("bash", { command: `git checkout -qb other && ${commit("six")}` });
		const six = git(ws, "rev-parse", "HEAD");
		assert.equal(git(h.cwd, "rev-parse", `sbx/${h.session.sessionManager.getSessionId()}/other`), six);
		assert.equal(bundles.length, 2);
		assert.deepEqual(prerequisites(bundles[1]), [five], "the next sync sends only what is new since the last");

		await h.callTool("bash", { command: "true" });
		assert.equal(bundles.length, 2, "nothing new, nothing transferred");
		assert.equal(readEntry("double", "sbx-1")?.uncommitted, false, "the registry records a clean turn");
		await h.callTool("bash", { command: "echo draft > draft.txt" });
		assert.equal(readEntry("double", "sbx-1")?.uncommitted, true, "and one that left uncommitted changes");
		deleteEntry("double", "sbx-1");
		await h.callTool("bash", { command: "true" });
		assert.equal(readEntry("double", "sbx-1")?.pid, process.pid, "an entry lost meanwhile comes back held, never ownerless");
		assert.equal(readEntry("double", "sbx-1")?.sessions.length, 1);

		assert.equal(git(h.cwd, "rev-parse", "HEAD"), hostHead, "the user's branch is untouched");
		assert.equal(git(h.cwd, "branch", "--show-current"), "feat");
		assert.equal(git(h.cwd, "for-each-ref", "refs/heads"), branches, "no branch created or moved");
		assert.equal(git(h.cwd, "status", "--porcelain"), status, "the working tree is untouched");
		assert.deepEqual(h.ui.notifications.filter((n) => n.type === "warning"), []);
	} finally {
		await h.dispose();
	}
});

test("a turn that pushes fetches the local origin; other turns do not", async () => {
	const adapter = createTempDirAdapter();
	const remote = join(tempDir("remote"), "app.git");
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN, "app") },
		prepare: (cwd) => {
			makeRepo(cwd);
			git(cwd, "clone", "-q", "--bare", cwd, remote);
			git(cwd, "remote", "set-url", "origin", remote); // the double runs on the host, so the Sandbox reaches it
		},
	});
	try {
		await h.callTool("bash", { command: commit("four") });
		assert.equal(git(h.cwd, "for-each-ref", "refs/remotes"), "", "no push, no fetch");

		await h.callTool("bash", { command: "git push -q origin HEAD:pushed" });
		const pushed = git(adapter.hostPath("sbx-1", "workspace"), "rev-parse", "HEAD");
		assert.equal(git(h.cwd, "rev-parse", "refs/remotes/origin/pushed"), pushed);
	} finally {
		await h.dispose();
	}
});

/** A session over a repo whose adapter is tampered with by `tamper`; one committing turn, then its warnings and refs. */
async function syncThrough(tamper: (adapter: ReturnType<typeof createTempDirAdapter>) => void) {
	const adapter = createTempDirAdapter();
	tamper(adapter);
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", PI_SBX_CONFIG_DIR: githubConfigDir(TOKEN, "app") },
		prepare: makeRepo,
	});
	try {
		await h.callTool("bash", { command: commit("four") });
		const warnings = h.ui.notifications.filter((n) => n.type === "warning").map((n) => n.message);
		return { warnings, refs: git(h.cwd, "for-each-ref", "refs/sbx") };
	} finally {
		await h.dispose();
	}
}

/** A tar holding the files of a new directory filled by `fill`. */
function tarOf(fill: (dir: string) => void) {
	const dir = tempDir("tar");
	fill(dir);
	return spawn("tar", ["-c", "-C", dir, "-f", "-", ...readdirSync(dir)], { stdio: ["ignore", "pipe", "inherit"] }).stdout;
}

test("a bundle archive holding anything but the bundle itself is rejected", async () => {
	for (const extra of ["file", "symlink"] as const) {
		const { warnings, refs } = await syncThrough((adapter) => {
			adapter.receive = async (id, source) => {
				const bundle = adapter.hostPath(id, source);
				return tarOf((dir) => {
					if (extra === "file") {
						copyFileSync(bundle, join(dir, basename(source)));
						writeFileSync(join(dir, "evil"), "x");
					} else symlinkSync(bundle, join(dir, basename(source)));
				});
			};
		});
		assert.equal(refs, "", extra);
		assert.match(warnings.join("\n"), /sync: failed.*unexpected/i, extra);
	}
});

test("a malformed branch line from the Sandbox is rejected, not applied", async () => {
	for (const line of ["branch nothex feat", "branch 0123456789abcdef0123456789abcdef01234567", "branch 0123456789abcdef0123456789abcdef01234567 a..b"]) {
		const { warnings, refs } = await syncThrough((adapter) => {
			const exec = adapter.exec;
			adapter.exec = (id, command, options) =>
				command.includes("refname:strip=2") ? (options.onData?.(Buffer.from(`${line}\n`)), Promise.resolve({ exitCode: 0 })) : exec(id, command, options);
		});
		assert.equal(refs, "", line);
		assert.match(warnings.join("\n"), /sync: failed.*malformed/i, line);
	}
});
