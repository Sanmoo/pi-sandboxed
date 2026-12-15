// Seam 3: the `pi-sbx` launcher run as a process, with a fake `pi` first on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../helpers/temp.ts";

const repoRoot = join(import.meta.dirname, "../..");

interface Run {
	status: number | null;
	stdout: string;
	stderr: string;
	/** What the fake `pi` received, or undefined if it never ran. */
	pi?: { argv: string[]; env: Record<string, string | undefined> };
}

/** Runs `pi-sbx` with `args` in a fresh home; `config` is written to the pi-sbx config file when given. */
function runPiSbx(args: string[], options: { config?: unknown; piExit?: number; bin?: string; docker?: string; setupFailure?: string; env?: Record<string, string> } = {}): Run & { home: string } {
	const home = tempDir("launcher");
	const binDir = join(home, "bin");
	mkdirSync(binDir);
	const out = join(home, "pi-received.json");
	writeFileSync(
		join(binDir, "pi"),
		`#!${process.execPath}\nprocess.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n${options.setupFailure ? `process.getBuiltinModule("node:fs").writeFileSync(process.env.PI_SBX_FAILURE_FILE, ${JSON.stringify(options.setupFailure)});\n` : ""}process.exit(${options.piExit ?? 0});\n`,
	);
	chmodSync(join(binDir, "pi"), 0o755);
	if (options.docker !== undefined) {
		writeFileSync(join(binDir, "docker"), `#!${process.execPath}\n${options.docker}\n`);
		chmodSync(join(binDir, "docker"), 0o755);
	}
	const configDir = join(home, "config");
	if (options.config !== undefined) {
		mkdirSync(configDir);
		writeFileSync(join(configDir, "config.json"), JSON.stringify(options.config));
	}
	const r = spawnSync(process.execPath, [options.bin ?? join(repoRoot, "bin/pi-sbx.js"), ...args], {
		cwd: home,
		encoding: "utf8",
		env: {
			PATH: `${binDir}:${process.env.PATH}`,
			HOME: home,
			PI_CODING_AGENT_DIR: join(home, "agent"),
			PI_SBX_CONFIG_DIR: configDir,
			...options.env,
		},
	});
	let pi: Run["pi"];
	try {
		pi = JSON.parse(readFileSync(out, "utf8"));
	} catch {}
	return { status: r.status, stdout: r.stdout, stderr: r.stderr, pi, home };
}

test("pi-sbx starts pi in sandbox mode, with the sandbox sessions dir, leaving the adapter to the extension", () => {
	const r = runPiSbx([], { config: { adapter: "docker-dind" } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.pi?.env.PI_SBX, "1");
	assert.equal(r.pi?.env.PI_SBX_ADAPTER, undefined, "only a typed --adapter is passed on");
	assert.equal(r.pi?.env.PI_SBX_PROFILE, undefined);
	assert.equal(r.pi?.env.PI_CODING_AGENT_SESSION_DIR, join(r.home, "agent/sbx-sessions"));
});

test("arguments other than pi-sbx's own reach pi unchanged", () => {
	const args = ["-c", "--session", "abc", "--resume", "--model", "x", "fix the --adapter docs", "--", "-p"];
	const r = runPiSbx(["--adapter", "daytona", ...args.slice(0, 3), "--adapter=docker-dind", ...args.slice(3)]);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.pi?.argv, args);
	assert.equal(r.pi?.env.PI_SBX_ADAPTER, "docker-dind", "the last --adapter wins");
});

test("--adapter accepts docker, docker-dind, daytona, lambda-microvm and lizard", () => {
	for (const adapter of ["docker", "docker-dind", "daytona", "lambda-microvm", "lizard"]) {
		const r = runPiSbx(["--adapter", adapter]);
		assert.equal(r.status, 0, r.stderr);
		assert.equal(r.pi?.env.PI_SBX_ADAPTER, adapter);
	}
});

test("an unknown adapter ends with an error, without starting pi", () => {
	for (const args of [["--adapter", "podman"], ["--adapter"]]) {
		const r = runPiSbx(args);
		assert.notEqual(r.status, 0);
		assert.equal(r.pi, undefined);
		assert.match(r.stderr, /^pi-sbx: .*(podman|needs a value)/m);
	}
});

test("-P, --profile and --profile= reach the extension as PI_SBX_PROFILE and are not passed to pi; -p still reaches pi", () => {
	for (const args of [["-P", "tools"], ["--profile", "tools"], ["--profile=tools"]]) {
		const r = runPiSbx(["-p", ...args, "hi"]);
		assert.equal(r.status, 0, r.stderr);
		assert.equal(r.pi?.env.PI_SBX_PROFILE, "tools", args.join(" "));
		assert.deepEqual(r.pi?.argv, ["-p", "hi"], args.join(" "));
	}
	const missing = runPiSbx(["-P"]);
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /^pi-sbx: --profile needs a value/m);
	for (const args of [["--profile="], ["-P", ""], ["--adapter="]]) {
		const empty = runPiSbx(args);
		assert.notEqual(empty.status, 0, args.join(" "));
		assert.equal(empty.pi, undefined);
		assert.match(empty.stderr, /^pi-sbx: --(profile|adapter) needs a value/m);
	}
});

test("PI_SBX_ADAPTER and PI_SBX_PROFILE from the caller's environment never reach pi; only typed flags do", () => {
	const r = runPiSbx([], { env: { PI_SBX_ADAPTER: "daytona", PI_SBX_PROFILE: "remote" } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.pi?.env.PI_SBX_ADAPTER, undefined);
	assert.equal(r.pi?.env.PI_SBX_PROFILE, undefined);
	const typed = runPiSbx(["-P", "tools"], { env: { PI_SBX_ADAPTER: "daytona" } });
	assert.equal(typed.status, 0, typed.stderr);
	assert.equal(typed.pi?.env.PI_SBX_PROFILE, "tools");
	assert.equal(typed.pi?.env.PI_SBX_ADAPTER, undefined);
});

test("-P together with --adapter ends with an error, without starting pi", () => {
	for (const args of [["-P", "tools", "--adapter", "docker"], ["--adapter=docker", "--profile=tools"]]) {
		const r = runPiSbx(args);
		assert.notEqual(r.status, 0);
		assert.equal(r.pi, undefined);
		assert.match(r.stderr, /^pi-sbx: .*--profile.*--adapter/m);
	}
});

test("--depth <n> reaches the extension as PI_SBX_DEPTH and is not passed to pi", () => {
	const r = runPiSbx(["--depth", "5", "-c"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.pi?.env.PI_SBX_DEPTH, "5");
	assert.deepEqual(r.pi?.argv, ["-c"]);
	assert.equal(runPiSbx([]).pi?.env.PI_SBX_DEPTH, undefined);
	for (const bad of ["0", "x", "1.5"]) {
		const rejected = runPiSbx([`--depth=${bad}`]);
		assert.notEqual(rejected.status, 0);
		assert.equal(rejected.pi, undefined);
		assert.match(rejected.stderr, /^pi-sbx: --depth/m);
	}
});

test("pi-sbx exits with pi's exit code", () => {
	assert.equal(runPiSbx([], { piExit: 3 }).status, 3);
});

test("a session whose Sandbox setup failed makes pi-sbx show the cause and exit non-zero", () => {
	const r = runPiSbx([], { setupFailure: "pi-sbx · the session does not open: build broke\n" });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /the session does not open: build broke/);
	assert.equal(runPiSbx([], { setupFailure: "x", piExit: 3 }).status, 3, "pi's own failure code is kept");
});

test("pi-sbx runs from an installed package, under node_modules", () => {
	const installed = join(tempDir("installed"), "node_modules/pi-sandboxed");
	for (const path of ["package.json", "bin", "src"]) cpSync(join(repoRoot, path), join(installed, path), { recursive: true });
	const r = runPiSbx(["--adapter", "daytona", "hi"], { bin: join(installed, "bin/pi-sbx.js") });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stderr, "");
	assert.deepEqual(r.pi?.argv, ["hi"]);
	assert.equal(r.pi?.env.PI_SBX_ADAPTER, "daytona");
});

test("pi-sbx prune --all --yes removes only the stopped Sandboxes the extension created, of docker and docker-dind, without starting pi", () => {
	// Fake docker: `ps` lists the labelled containers; every call is appended to calls.log.
	const docker = `const fs = process.getBuiltinModule("node:fs"), args = process.argv.slice(2);
fs.appendFileSync(process.getBuiltinModule("node:path").join(process.env.HOME, "calls.log"), JSON.stringify(args) + "\\n");
if (args[0] === "ps" && args.includes("label=pi-sandboxed.adapter=docker")) process.stdout.write("aaa running\\nbbb exited\\nccc created\\n");
if (args[0] === "ps" && args.includes("label=pi-sandboxed.adapter=docker-dind")) process.stdout.write("ddd exited\\n");`;
	const unconfirmed = runPiSbx(["prune", "--all"], { docker });
	assert.equal(unconfirmed.status, 1, "without a terminal or --yes");
	assert.match(unconfirmed.stdout, /docker bbb · unknown owner/);
	assert.equal(readFileSync(join(unconfirmed.home, "calls.log"), "utf8").includes('"rm"'), false, "nothing removed");
	const r = runPiSbx(["prune", "--all", "--yes"], { docker });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.pi, undefined);
	const calls = readFileSync(join(r.home, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
	const removed = calls.filter((c) => c[0] === "rm").map((c) => c.at(-1));
	assert.deepEqual(removed, ["bbb", "ccc", "ddd"]);
	assert.match(r.stdout, /docker: bbb: removed\ndocker: ccc: removed\ndocker-dind: ddd: removed/);
});

test("pi-sbx prune refuses an unknown option, and --all together with ids", () => {
	assert.match(runPiSbx(["prune", "--force"]).stderr, /unknown option --force/);
	const r = runPiSbx(["prune", "--all", "abc"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /either --all or Sandbox ids/);
});

test("pi-sbx prune skips an adapter that is not available", () => {
	const r = runPiSbx(["prune"], { docker: `process.stderr.write("Cannot connect to the Docker daemon"); process.exit(1);` });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /docker: skipped \(.*Cannot connect to the Docker daemon/);
	assert.doesNotMatch(r.stdout, /daytona/, "without a key daytona is left out silently");
	assert.doesNotMatch(r.stdout, /lambda-microvm/, "without its config lambda-microvm is left out silently");
	assert.doesNotMatch(r.stdout, /lizard/, "without its config and key lizard is left out silently");
});

test("pi-sbx prune reports daytona's error when a key is set", () => {
	const r = runPiSbx(["prune"], {
		docker: "",
		// Nothing listens on port 9: the API cannot be reached.
		env: { DAYTONA_API_KEY: "dtn_test", DAYTONA_V2_API_URL: "http://127.0.0.1:9" },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /daytona: skipped \(/);
});

test("pi-sbx prune reports lambda-microvm's error when its config exists", () => {
	const r = runPiSbx(["prune"], {
		docker: "",
		config: { lambdaMicrovm: { region: "us-east-1", bucket: "b", buildRoleArn: "arn:aws:iam::123456789012:role/r", architecture: "arm64" } },
		// Nothing listens on port 9: the API cannot be reached.
		env: { AWS_ENDPOINT_URL: "http://127.0.0.1:9", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_MAX_ATTEMPTS: "1" },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /lambda-microvm: skipped \(/);
});

test("--rebuild reaches the extension as PI_SBX_REBUILD=1 and is not passed to pi", () => {
	const r = runPiSbx(["-c", "--rebuild", "hi"]);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.pi?.argv, ["-c", "hi"]);
	assert.equal(r.pi?.env.PI_SBX_REBUILD, "1");
	assert.equal(runPiSbx([]).pi?.env.PI_SBX_REBUILD, undefined);
});

test("--recreate reaches the extension as PI_SBX_RECREATE=1 and is not passed to pi", () => {
	const r = runPiSbx(["-c", "-P", "tools", "--recreate", "hi"]);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.pi?.argv, ["-c", "hi"]);
	assert.equal(r.pi?.env.PI_SBX_RECREATE, "1");
	assert.equal(r.pi?.env.PI_SBX_PROFILE, "tools");
	assert.equal(runPiSbx([]).pi?.env.PI_SBX_RECREATE, undefined);
});

test("pi started from a Pi session's shell inherits its model and thinking level; typed flags win, a resumed session keeps its own", () => {
	const env = { PI_PROVIDER: "p", PI_MODEL: "m", PI_REASONING_LEVEL: "high" };
	const argv = (args: string[], e: Record<string, string> = env) => {
		const r = runPiSbx(args, { env: e });
		assert.equal(r.status, 0, r.stderr);
		return r.pi?.argv;
	};
	assert.deepEqual(argv(["-P", "tools", "hi"]), ["--model", "p/m", "--thinking", "high", "hi"]);
	for (const typed of [["--model", "x"], ["--model=x"], ["--provider", "x"], ["--models", "x"]]) {
		assert.deepEqual(argv(typed), ["--thinking", "high", ...typed], typed.join(" "));
	}
	for (const typed of [["--thinking", "low"], ["--thinking=low"]]) assert.deepEqual(argv(typed), ["--model", "p/m", ...typed], typed.join(" "));
	assert.deepEqual(argv(["--model", "x:low"]), ["--model", "x:low"]);
	assert.deepEqual(argv(["--model=x:low"]), ["--model=x:low"]);
	assert.deepEqual(argv(["--model", "llama3:8b"]), ["--thinking", "high", "--model", "llama3:8b"], "a colon in the model id is no level");
	for (const resume of [["-c"], ["--continue"], ["-r"], ["--resume"], ["--session", "s"], ["--session=s"], ["--fork", "s"]]) {
		assert.deepEqual(argv(resume), resume, resume.join(" "));
	}
	assert.deepEqual(argv([], { PI_MODEL: "m" }), [], "--model needs both PI_PROVIDER and PI_MODEL");
	assert.deepEqual(argv([], { PI_REASONING_LEVEL: "low" }), ["--thinking", "low"]);
});
