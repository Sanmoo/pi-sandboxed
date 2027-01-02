// The runner's HTTP API (ADR-0009, ADR-0014), with the real runner started as a local process: what a proxy that holds
// the headers until the first body byte and never forwards the request's close (Lizard's) needs from it.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RUNNER_SOURCE } from "../../src/adapters/lambda-microvm.ts";
import { tempDir } from "../helpers/temp.ts";

let endpoint: string;
const runners: ChildProcess[] = [];

/** Starts a runner whose commands find `PATH`, with the image's ENV `env`, and answers its endpoint once it is up. */
async function startRunner(PATH = process.env.PATH, env: Record<string, string> = {}) {
	const port = async () => {
		const server = createServer().listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address() as { port: number };
		server.close();
		return port;
	};
	const [api, hooks] = [await port(), await port()];
	const started = spawn("python3", ["-I", RUNNER_SOURCE], {
		env: { PATH, ...env, PI_SBX_RUNNER_PORT: String(api), PI_SBX_RUNNER_HOOKS_PORT: String(hooks) },
		stdio: ["ignore", "inherit", "inherit"],
		detached: true,
	});
	runners.push(started);
	const url = `http://127.0.0.1:${api}`;
	for (let i = 0; !(await fetch(`${url}/health`).catch(() => undefined))?.ok; i++) {
		assert.ok(i < 100, "the runner did not start");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return url;
}

before(async () => {
	endpoint = await startRunner();
});
after(() => {
	for (const started of runners) {
		try {
			process.kill(-started.pid!, "SIGKILL");
		} catch {}
	}
});

/** Starts an exec and reads its frames (a type byte, a 4-byte big-endian length, the payload) one at a time. */
async function exec(command: string, url = endpoint, cwd = tempDir("runner-cwd")) {
	const response = await fetch(`${url}/exec`, {
		method: "POST",
		body: JSON.stringify({ command, env: {}, cwd }),
	});
	const reader = response.body!.getReader();
	let buffer = Buffer.alloc(0);
	const next = async (): Promise<[string, Buffer] | undefined> => {
		while (buffer.length < 5 || buffer.length < 5 + buffer.readUInt32BE(1)) {
			const { done, value } = await reader.read();
			if (done) return undefined;
			buffer = Buffer.concat([buffer, value]);
		}
		const end = 5 + buffer.readUInt32BE(1);
		const frame: [string, Buffer] = [String.fromCharCode(buffer[0]), buffer.subarray(5, end)];
		buffer = buffer.subarray(end);
		return frame;
	};
	return { response, next };
}

/** Whether a process of the group led by `pgid` still runs (orphans may linger as zombies until someone reaps them). */
const groupRuns = (pgid: number) =>
	execFileSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8" })
		.split("\n")
		.some((line) => line.trim().split(/\s+/)[0] === String(pgid) && !line.includes("Z"));

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("the runner's servers bind without a DNS lookup, which may hang where DNS is slow", () => {
	const script = `import importlib.util, socket, sys
def lookup(*args):
    raise AssertionError("DNS lookup")
socket.getfqdn = socket.gethostbyaddr = lookup
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
runner.Server(("127.0.0.1", 0), runner.Hooks).server_close()`;
	execFileSync("python3", ["-I", "-B", "-c", script, RUNNER_SOURCE], { stdio: ["ignore", "ignore", "pipe"] });
});

test("an exec of a silent command answers headers and a first frame with the exec id and pid before the command ends", async () => {
	const started = Date.now();
	const { response, next } = await exec("sleep 5");
	assert.equal(response.status, 200);
	const [kind, payload] = (await next())!;
	assert.ok(Date.now() - started < 2000, "the first frame came before the command ended");
	assert.equal(kind, "p");
	const { id, pid } = JSON.parse(payload.toString());
	assert.equal(typeof id, "string");
	assert.ok(alive(pid), "the pid is the running command's");
	await fetch(`${endpoint}/kill?id=${id}`, { method: "POST" });
});

test("the kill route kills the open exec's whole process group, and the exec ends without an exit code", async () => {
	const { next } = await exec("sleep 30 & sleep 30");
	const { id, pid } = JSON.parse((await next())![1].toString());
	assert.equal((await fetch(`${endpoint}/kill?id=${id}`, { method: "POST" })).status, 204);
	assert.deepEqual(await next(), ["x", Buffer.from("null")]);
	assert.equal(await next(), undefined);
	assert.ok(!groupRuns(pid), "no process of the group is left");
	assert.equal((await fetch(`${endpoint}/kill?id=${id}`, { method: "POST" })).status, 404, "a finished exec is unknown");
});

test("the kill route kills nothing for an unknown id", async () => {
	const { next } = await exec("sleep 0.5; echo done");
	const [, payload] = (await next())!;
	assert.equal((await fetch(`${endpoint}/kill?id=unknown`, { method: "POST" })).status, 404);
	assert.equal((await fetch(`${endpoint}/kill`, { method: "POST" })).status, 404);
	assert.deepEqual(await next(), ["o", Buffer.from("done\n")]);
	assert.deepEqual(await next(), ["x", Buffer.from("0")]);
	assert.ok(JSON.parse(payload.toString()).pid);
});

/** A runner whose `tar` reads the archive, prints `stderr` and exits with `code`, like GNU tar on a failed extraction. */
async function runnerWithTar(stderr: string, code: number) {
	const bin = tempDir("runner-bin");
	writeFileSync(join(bin, "tar"), `#!/bin/sh\ncat >/dev/null\nprintf '%b\\n' ${JSON.stringify(stderr)} >&2\nexit ${code}\n`, { mode: 0o755 });
	return startRunner(`${bin}:${process.env.PATH}`);
}

const send = (url: string) =>
	fetch(`${url}/send?path=${encodeURIComponent(tempDir("runner-send"))}`, { method: "POST", body: "archive" });

test("send succeeds when tar fails only on directories whose inode changed during the extraction", async () => {
	const url = await runnerWithTar(
		"tar: a/node_modules/.bin: Directory renamed before its status could be extracted\ntar: a: Directory renamed before its status could be extracted\ntar: Exiting with failure status due to previous errors",
		2,
	);
	const response = await send(url);
	assert.equal(response.status, 204, await response.text());
});

test("send fails when tar fails on anything else, even alongside a renamed directory", async () => {
	const url = await runnerWithTar("tar: a: Directory renamed before its status could be extracted\ntar: b: Cannot open: Permission denied", 2);
	const response = await send(url);
	assert.equal(response.status, 500);
	assert.match(await response.text(), /Permission denied/);
});

// The image's USER (ADR-0014). Switching users takes root; elsewhere the remote suite covers these.
const needsRoot = { skip: process.getuid?.() !== 0 && "needs root" };

/** A directory any user can enter. */
function openDir(name: string) {
	const dir = tempDir(name);
	chmodSync(dir, 0o755);
	return dir;
}

async function output(url: string, command: string) {
	const { next } = await exec(command, url, openDir("runner-cwd"));
	let out = "";
	for (let frame = await next(); frame; frame = await next()) if (frame[0] === "o") out += frame[1];
	return out;
}

test("with a user configured, commands run with its uid, gid, groups and passwd HOME", needsRoot, async () => {
	const url = await startRunner(undefined, { PI_SBX_RUNNER_USER: "nobody" });
	const id = (flag: string) => execFileSync("id", [flag, "nobody"], { encoding: "utf8" });
	const home = execFileSync("getent", ["passwd", "nobody"], { encoding: "utf8" }).split(":")[5];
	assert.equal(await output(url, "id -u; id -g; id -G; echo $HOME"), `${id("-u")}${id("-g")}${id("-G")}${home}\n`);
	// The command's output pipe is the user's too: a script may reopen it by name.
	assert.equal(await output(url, "echo reopened > /dev/stderr"), "reopened\n");
});

test("the image's HOME wins over the passwd one", needsRoot, async () => {
	const url = await startRunner(undefined, { PI_SBX_RUNNER_USER: "nobody", HOME: "/srv" });
	assert.equal(await output(url, "echo $HOME"), "/srv\n");
});

test("a uid without a passwd entry runs with group 0, no other group and HOME /", needsRoot, async () => {
	const url = await startRunner(undefined, { PI_SBX_RUNNER_USER: "12345" });
	assert.equal(await output(url, "id -u; id -g; id -G; echo $HOME"), "12345\n0\n0\n/\n");
});

test("a group given with the user, by name or number, replaces the user's groups", needsRoot, async () => {
	assert.equal(await output(await startRunner(undefined, { PI_SBX_RUNNER_USER: "nobody:12346" }), "id -g; id -G"), "12346\n12346\n");
	assert.equal(await output(await startRunner(undefined, { PI_SBX_RUNNER_USER: "12345:daemon" }), "id -u; id -G"), "12345\n1\n");
});

test("with USER root nothing changes", async () => {
	const url = await startRunner(undefined, { PI_SBX_RUNNER_USER: "root" });
	assert.equal(await output(url, "echo \"[$HOME]\""), "[]\n");
});

test("what a send creates belongs to the user, the destination and its parents included; what existed keeps its owner", needsRoot, async () => {
	const url = await startRunner(undefined, { PI_SBX_RUNNER_USER: "12345:12346" });
	const existing = openDir("runner-send");
	mkdirSync(join(existing, "kept"));
	const source = tempDir("runner-source");
	mkdirSync(join(source, "kept"));
	mkdirSync(join(source, "deep", "er"), { recursive: true });
	writeFileSync(join(source, "kept", "new.txt"), "x");
	writeFileSync(join(source, "deep", "er", "file.txt"), "x");
	symlinkSync("file.txt", join(source, "deep", "er", "link"));
	const post = (destination: string, args: string[]) =>
		fetch(`${url}/send?path=${encodeURIComponent(destination)}`, { method: "POST", body: execFileSync("tar", ["-c", "-C", source, "-f", "-", ...args]) });
	const owner = (path: string) => {
		const { uid, gid } = lstatSync(join(existing, path));
		return `${uid}:${gid}`;
	};

	// `.` is an archive entry for the destination itself.
	const response = await post(join(existing, "a", "b"), ["."]);
	assert.equal(response.status, 204, await response.text());
	for (const path of ["a", "a/b", "a/b/kept", "a/b/kept/new.txt", "a/b/deep/er", "a/b/deep/er/file.txt", "a/b/deep/er/link"]) {
		assert.equal(owner(path), "12345:12346", path);
	}
	assert.equal(owner("."), "0:0");

	// Only member paths, no directory entries: the parents tar makes on the way are the user's too.
	assert.equal((await post(existing, ["kept/new.txt", "deep/er/file.txt"])).status, 204);
	assert.equal(owner("kept"), "0:0", "it was there already");
	for (const path of ["kept/new.txt", "deep", "deep/er", "deep/er/file.txt"]) assert.equal(owner(path), "12345:12346", path);
	assert.equal(owner("."), "0:0");
});

test("--own gives a directory to the image's user, and fails naming a user or group the image does not have", needsRoot, () => {
	const own = (user: string) => {
		const dir = tempDir("runner-own");
		execFileSync("python3", ["-I", RUNNER_SOURCE, "--own", dir], { env: { PATH: process.env.PATH, PI_SBX_RUNNER_USER: user }, stdio: "pipe" });
		const { uid, gid } = statSync(dir);
		return `${uid}:${gid}`;
	};
	assert.equal(own("12345"), "12345:0");
	assert.equal(own(""), "0:0");
	assert.throws(() => own("fulano"), /no user fulano in the image/);
	assert.throws(() => own("nobody:beltrano"), /no group beltrano in the image/);
});
