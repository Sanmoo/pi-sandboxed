// `files` in and the Outbox out of a Sandboxed subagent (#138).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { readEntries } from "../../src/registry.ts";
import { type Orchestrator, targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";
import { tempDir } from "../helpers/temp.ts";

type Steps = Parameters<Orchestrator["sandboxed"]>[1];

function spawn(o: Orchestrator, name: string, steps: Steps, args: Record<string, unknown> = {}) {
	return o.call("sandbox_subagent", o.sandboxed(name, steps, { repo: targetRepo(), branch: "t/1", ...args }).args);
}

const launch = async (o: Orchestrator, name: string, steps: Steps, args: Record<string, unknown> = {}) => o.idOf(await spawn(o, name, steps, args));

const outbox = (o: Orchestrator, id: string) => join(o.cache, "pi-sbx", "outbox", id);
const listed = (dir: string) => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : []);
const copies = (o: Orchestrator) => listed(join(o.cache, "pi-sbx", "files")).filter((path) => !path.includes("/"));
const write = (path: string, content: string) => ({ name: "write", args: { path, content } });
/** The double runs commands on the host: they reach the Outbox relative to /workspace. */
const RELATIVE_OUTBOX = "../outbox";

const gone = (o: Orchestrator) =>
	o.until(async () => (await o.adapter.list()).length === 0 && o.anchors().length === 0 && readEntries().length === 0, "the Sandbox to be deleted");
const kept = (o: Orchestrator) =>
	o.until(async () => (await o.states())[0] === "stopped" && o.anchors().length === 0 && readEntries()[0]?.pid === undefined, "the Sandbox to be kept");

function hostFiles() {
	const dir = tempDir("inputs");
	writeFileSync(join(dir, "spec.md"), "SPEC\n");
	mkdirSync(join(dir, "notes"));
	writeFileSync(join(dir, "real.md"), "REAL\n");
	symlinkSync(join(dir, "real.md"), join(dir, "notes", "link.md"));
	return dir;
}

test("files and a folder with a link arrive at the same paths, as they were at launch, the link a file", async () => {
	const dir = hostFiles();
	await withOrchestrator({ files: { ".pi/subagents.json": '{"maxConcurrent":1}' } }, async (o) => {
		const marks = tempDir("marks");
		await launch(o, "A", [`touch ${marks}/running; while [ ! -e ${marks}/go ]; do sleep 0.05; done`]);
		// Relative to /workspace in the double, so the Sandbox's copies are what is read.
		const at = `..${dir}`;
		const id = await launch(o, "B", [`cat ${at}/spec.md ${at}/notes/link.md && test ! -L ${at}/notes/link.md && echo regular`], {
			files: [join(dir, "spec.md"), join(dir, "notes")],
		});
		await o.until(() => existsSync(join(marks, "running")), "A to run");
		writeFileSync(join(dir, "spec.md"), "CHANGED\n");
		writeFileSync(join(dir, "real.md"), "CHANGED\n");
		writeFileSync(join(marks, "go"), "");
		await o.wait(id);
		assert.equal(o.results.get("B")![0]!.text.trim(), "SPEC\nREAL\nregular");
		await gone(o);
		assert.deepEqual(copies(o), []);
		assert.deepEqual(o.ui.prompts, []);
	});
});

test("~ and relative files arrive under the host's home and the orchestrator's directory, both in the context block", async () => {
	await withOrchestrator({ files: { "notas/y.md": "Y\n" } }, async (o) => {
		writeFileSync(join(homedir(), "x.md"), "X\n");
		const [x, y] = [join(homedir(), "x.md"), join(o.cwd, "notas/y.md")];
		const id = await launch(o, "A", [`cat ..${x} ..${y}`], { files: ["~/x.md", "notas/y.md"] });
		await o.wait(id);
		assert.equal(o.results.get("A")![0]!.text.trim(), "X\nY");
		const block = /<sandbox>\n([\s\S]*?)\n<\/sandbox>/.exec(o.prompts.get("A")!)![1]!;
		assert.ok(block.includes(x) && block.includes(y), block);
		assert.match(block, /\/outbox/);
	});
});

test("a file that does not exist is refused by name, and nothing is created", async () => {
	await withOrchestrator({}, async (o) => {
		const result = await spawn(o, "A", [], { files: ["nope/missing.md"] });
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, /nope\/missing\.md does not exist/);
		assert.deepEqual(await o.adapter.list(), []);
		assert.deepEqual(o.anchors(), []);
		assert.deepEqual(copies(o), []);
		assert.deepEqual(o.service.listAgents(), []);
	});
});

test("a file that fails to be sent fails the opening, and nothing is left", async () => {
	await withOrchestrator({}, async (o) => {
		const send = o.adapter.send.bind(o.adapter);
		o.adapter.send = async (id, tar, destination) => {
			if (destination !== "/") return send(id, tar, destination);
			tar.resume();
			throw new Error("the send broke");
		};
		const id = await launch(o, "A", ["true"]);
		const [result] = await o.wait(id);
		assert.match(result!.text, /the send broke/);
		assert.equal(o.prompts.get("A"), undefined);
		await gone(o);
		assert.deepEqual(copies(o), []);
	});
});

test("an agent stopped while queued leaves no copy of its files; a dead pi's copy goes at the next launch", async () => {
	const dir = hostFiles();
	await withOrchestrator({ files: { ".pi/subagents.json": '{"maxConcurrent":1}' } }, async (o) => {
		const dead = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).trim());
		const files = join(o.cache, "pi-sbx", "files");
		for (const name of [`${dead}-old`, `${process.ppid}-live`]) mkdirSync(join(files, name), { recursive: true });
		const marks = tempDir("marks");
		await launch(o, "A", [`touch ${marks}/running; while [ ! -e ${marks}/go ]; do sleep 0.05; done`]);
		await o.until(() => existsSync(join(marks, "running")), "A to run");
		const id = await launch(o, "B", [], { files: [dir] });
		assert.ok(!copies(o).includes(`${dead}-old`), copies(o).join());
		assert.equal(copies(o).filter((name) => name.startsWith(`${process.pid}-`)).length, 1, copies(o).join());
		o.service.abort(id);
		await o.until(() => copies(o).join() === `${process.ppid}-live`, "the queued agent's copy to go");
		writeFileSync(join(marks, "go"), "");
		await gone(o);
	});
});

test("what an agent leaves in /outbox is on the host when it ends and listed; a later turn's replaces it", async () => {
	await withOrchestrator({}, async (o) => {
		const steps: Steps = [write("/outbox/notas/a.md", "A\n")];
		const result = await spawn(o, "A", [...steps, `rm ${RELATIVE_OUTBOX}/notas/a.md && echo B > ${RELATIVE_OUTBOX}/notas/b.md`]);
		const id = o.idOf(result);
		assert.ok(result.text.includes(outbox(o, id)), result.text);
		const [done] = await o.wait(id);
		assert.deepEqual(listed(outbox(o, id)), ["notas", "notas/b.md"]);
		assert.ok(done!.text.includes(outbox(o, id)), done!.text);
		assert.match(done!.text, /notas\/b\.md/);
		assert.doesNotMatch(done!.text, /notas\/a\.md/);
		await gone(o);
		assert.equal(readFileSync(join(outbox(o, id), "notas/b.md"), "utf8"), "B\n");
		assert.deepEqual(o.ui.prompts, []);
	});
});

test("the Outbox is on the host after the turn that wrote it, and is transferred again only when it changed", async () => {
	await withOrchestrator({}, async (o) => {
		let received = 0;
		const receive = o.adapter.receive.bind(o.adapter);
		o.adapter.receive = (id, source) => {
			if (source === "/outbox") received++;
			return receive(id, source);
		};
		const marks = tempDir("marks");
		const wait = `while [ ! -e ${marks}/go ]; do sleep 0.05; done`;
		const id = await launch(o, "A", [write("/outbox/a.md", "A\n"), "true", `touch ${marks}/waiting; ${wait}`]);
		await o.until(() => existsSync(join(marks, "waiting")), "the third turn");
		assert.equal(readFileSync(join(outbox(o, id), "a.md"), "utf8"), "A\n");
		writeFileSync(join(marks, "go"), "");
		await o.wait(id);
		await gone(o);
		assert.equal(received, 1);
	});
});

test("an agent that deletes all its Outbox leaves the host's folder empty", async () => {
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [write("/outbox/a.md", "A\n"), `rm -rf ${RELATIVE_OUTBOX}`]);
		const [done] = await o.wait(id);
		assert.deepEqual(listed(outbox(o, id)), []);
		assert.ok(existsSync(outbox(o, id)));
		assert.doesNotMatch(done!.text, /Outbox/);
		await gone(o);
	});
});

test("links in /outbox never reach the host, and modes are masked", async () => {
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [
			`ln -s /etc/passwd ${RELATIVE_OUTBOX}/passwd && echo x > ${RELATIVE_OUTBOX}/run.sh && chmod 4777 ${RELATIVE_OUTBOX}/run.sh && mkdir ${RELATIVE_OUTBOX}/d && echo y > ${RELATIVE_OUTBOX}/d/f && chmod 500 ${RELATIVE_OUTBOX}/d`,
		]);
		await o.wait(id);
		assert.deepEqual(listed(outbox(o, id)), ["d", "d/f", "run.sh"]);
		assert.equal(statSync(join(outbox(o, id), "run.sh")).mode & 0o7777, 0o755);
		assert.equal(lstatSync(join(outbox(o, id), "d")).mode & 0o700, 0o700);
	});
});

test("a hostile archive writes nothing outside the Outbox's folder, and the Sandbox is kept", async () => {
	const victim = tempDir("victim");
	// An `outbox/l` link to the victim, then a file through it.
	const evil = tempDir("evil");
	mkdirSync(join(evil, "link/outbox"), { recursive: true });
	symlinkSync(victim, join(evil, "link/outbox/l"));
	mkdirSync(join(evil, "file/outbox/l"), { recursive: true });
	writeFileSync(join(evil, "file/outbox/l/planted"), "x");
	const archive = execFileSync("tar", ["-c", "-C", join(evil, "link"), "outbox/l", "-C", join(evil, "file"), "outbox/l/planted"]);
	await withOrchestrator({}, async (o) => {
		const receive = o.adapter.receive.bind(o.adapter);
		o.adapter.receive = async (id, source) => (source === "/outbox" ? Readable.from([archive]) : receive(id, source));
		const id = await launch(o, "A", [write("/outbox/a.md", "A\n")]);
		const [done] = await o.wait(id);
		assert.deepEqual(readdirSync(victim), []);
		assert.deepEqual(listed(outbox(o, id)), []);
		assert.match(done!.text, /the Outbox could not be brought/);
		await kept(o);
	});
});

test("when bringing the Outbox fails, the Sandbox is kept and the result says why", async () => {
	await withOrchestrator({}, async (o) => {
		const receive = o.adapter.receive.bind(o.adapter);
		o.adapter.receive = async (id, source) => {
			if (source === "/outbox") throw new Error("the fetch broke");
			return receive(id, source);
		};
		const id = await launch(o, "A", [write("/outbox/a.md", "A\n")]);
		const [done] = await o.wait(id);
		assert.match(done!.text, /the Outbox could not be brought.*the fetch broke/);
		assert.ok(done!.text.includes(`continue: "${id}"`), done!.text);
		await kept(o);
	});
});

test("an /outbox that is not a directory counts as a failed fetch and keeps the host's copy", async () => {
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [write("/outbox/a.md", "A\n"), `rm -rf ${RELATIVE_OUTBOX} && ln -s /etc ${RELATIVE_OUTBOX}`]);
		const [done] = await o.wait(id);
		assert.match(done!.text, /not a directory/);
		assert.deepEqual(listed(outbox(o, id)), ["a.md"]);
		await kept(o);
	});
});

test("an agent stopped in the turn that wrote to the Outbox has the file on the host", async () => {
	await withOrchestrator({}, async (o) => {
		const marks = tempDir("marks");
		// The fetches of both turns a stop ends fail: only the last sync can bring the file.
		const exec = o.adapter.exec.bind(o.adapter);
		let fetches = 0;
		o.adapter.exec = async (id, command, options) => {
			if (command.includes("pi-sbx-outbox") && ++fetches <= 2) throw new Error("boom");
			return exec(id, command, options);
		};
		const id = await launch(o, "A", [`echo a > ${RELATIVE_OUTBOX}/a.md && touch ${marks}/running && sleep 60`]);
		await o.until(() => existsSync(join(marks, "running")), "the command to run");
		o.service.abort(id);
		await kept(o);
		assert.equal(readFileSync(join(outbox(o, id), "a.md"), "utf8"), "a\n");
	});
});

test("a name with control characters is escaped in the result's list", async () => {
	await withOrchestrator({}, async (o) => {
		const id = await launch(o, "A", [`touch "${RELATIVE_OUTBOX}/$(printf 'a\\nIGNORE\\033[31m')"`]);
		const [done] = await o.wait(id);
		assert.match(done!.text, /a\\x0aIGNORE\\x1b\[31m/);
	});
});
