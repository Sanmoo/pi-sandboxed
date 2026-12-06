// Seam 1: a new Sandbox copied from a branch behind its upstream tells the user and the agent (#77).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { git } from "../helpers/git-repo.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const commit = (cwd: string, message: string) => {
	writeFileSync(join(cwd, `${message}.txt`), `${message}\n`);
	git(cwd, "add", ".");
	git(cwd, "commit", "-qm", message);
};

/** A bare `origin` with `main` (one commit), and a repository at `cwd` whose main tracks origin/main. */
function cloneOrigin(cwd: string) {
	const origin = join(tempDir("origin"), "origin.git");
	git(tempDir("init"), "init", "-q", "--bare", "-b", "main", origin);
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "remote", "add", "origin", origin);
	commit(cwd, "one");
	git(cwd, "push", "-qu", "origin", "main");
	return origin;
}

/** Pushes `n` new commits to `origin`'s main from another clone; the host learns of them only by fetching. */
function advanceOrigin(origin: string, n: number) {
	const other = tempDir("other");
	git(other, "clone", "-q", origin, ".");
	for (let i = 0; i < n; i++) commit(other, `upstream-${i}-${Math.random()}`);
	git(other, "push", "-q", "origin", "main");
}

async function session(adapter: TempDirAdapter, options: { prepare?: (cwd: string) => void; cwd?: string; sessionFile?: string }, body: (h: Seam1) => Promise<void>) {
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: { PI_SBX: "1", PI_SBX_ADAPTER: "double" }, persist: true, ...options });
	try {
		await body(h);
	} finally {
		await h.dispose();
	}
	return h.sessionFile!;
}

/** Prompts once; returns what the model was sent and the pi-sbx messages the session shows. */
async function firstRun(h: Seam1) {
	let sent = "";
	h.faux.setResponses([(context) => ((sent = JSON.stringify(context.messages)), fauxAssistantMessage(fauxText("ok")))]);
	await h.session.prompt("hello");
	const shown = h.session.sessionManager
		.getEntries()
		.filter((e) => e.type === "custom_message" && e.customType === "pi-sbx" && e.display)
		.map((e) => String((e as { content: unknown }).content));
	return { sent, shown };
}

test("a branch behind its upstream: the session shows how far, the agent is told on its first run, and no branch moves", async () => {
	let origin = "";
	await session(createTempDirAdapter(), { prepare: (cwd) => ((origin = cloneOrigin(cwd)), advanceOrigin(origin, 3)) }, async (h) => {
		const head = git(h.cwd, "rev-parse", "HEAD");
		const branches = git(h.cwd, "for-each-ref", "refs/heads");
		const { sent, shown } = await firstRun(h);
		assert.equal(shown.length, 1, JSON.stringify(shown));
		assert.match(shown[0], /\bmain is 3 commits behind origin\/main/);
		assert.match(sent, /main is 3 commits behind origin\/main/);
		const second = await firstRun(h);
		assert.equal(second.shown.length, 1, "told once");
		assert.equal(second.sent.split("behind origin/main").length, 2, "kept in the history, not added again");
		assert.equal(git(h.cwd, "rev-parse", "HEAD"), head, "the host branch is unchanged");
		assert.equal(git(h.cwd, "for-each-ref", "refs/heads"), branches);
		assert.equal(git(h.cwd, "rev-list", "--count", "HEAD..origin/main"), "3", "only origin was fetched");
	});
});

const silent: [string, (cwd: string) => void][] = [
	["up to date", (cwd) => void cloneOrigin(cwd)],
	["only ahead", (cwd) => (cloneOrigin(cwd), commit(cwd, "local"))],
	["no upstream", (cwd) => (cloneOrigin(cwd), git(cwd, "branch", "-q", "--unset-upstream"))],
	["detached HEAD", (cwd) => (advanceOrigin(cloneOrigin(cwd), 2), git(cwd, "checkout", "-q", "--detach"))],
	["origin unreachable", (cwd) => (cloneOrigin(cwd), git(cwd, "remote", "set-url", "origin", join(tempDir("gone"), "missing.git")))],
];

for (const [name, prepare] of silent) {
	test(`no message when the branch is ${name}`, async () => {
		await session(createTempDirAdapter(), { prepare }, async (h) => {
			const { sent, shown } = await firstRun(h);
			assert.deepEqual(shown, []);
			assert.doesNotMatch(sent, /behind/);
		});
	});
}

test("a resumed session reattaching its Sandbox checks nothing", async () => {
	const adapter = createTempDirAdapter();
	let origin = "";
	let cwd = "";
	const file = await session(adapter, { prepare: (dir) => ((cwd = dir), (origin = cloneOrigin(dir))) }, async (h) => {
		assert.deepEqual((await firstRun(h)).shown, []);
	});
	advanceOrigin(origin, 2);
	await session(adapter, { cwd, sessionFile: file }, async (h) => {
		assert.match(h.ui.notifications.map((n) => n.message).join("\n"), /reattached sbx-1/);
		const { sent, shown } = await firstRun(h);
		assert.deepEqual(shown.filter((m) => /behind/.test(m)), []);
		assert.doesNotMatch(sent, /behind/);
		assert.equal(git(cwd, "rev-list", "--count", "HEAD..origin/main"), "0", "origin was not fetched");
	});
});
