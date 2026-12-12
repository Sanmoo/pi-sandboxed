// The `pi-sbx` command: starts `pi` in sandbox mode, or runs one of pi-sbx's own subcommands.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createDaytonaAdapter, daytonaApiKey } from "./adapters/daytona.ts";
import { createDockerAdapter, createDockerDindAdapter } from "./adapters/docker.ts";
import { createLambdaMicrovmAdapter } from "./adapters/lambda-microvm.ts";
import { createLizardAdapter, hasLizardApiKey } from "./adapters/lizard.ts";
import { readConfig } from "./config.ts";
import { githubSetup } from "./github-setup.ts";
import { lambdaMicrovmSetup } from "./lambda-microvm-setup.ts";
import { lizardSetup } from "./lizard-setup.ts";
import type { SandboxAdapter } from "./adapter.ts";
import { list } from "./list.ts";
import { prune } from "./prune.ts";

export const ADAPTER_NAMES = ["docker", "docker-dind", "daytona", "lambda-microvm", "lizard"];

/** pi-sbx's own subcommands, by first argument (`list`, `prune`, `github-setup`, `lambda-microvm-setup`, `lizard-setup`); each resolves to an exit code. */
const subcommands: Record<string, (args: string[]) => Promise<number>> = {
	list: async (args) => {
		const unknown = args.find((a) => a !== "--all");
		if (unknown) throw new Error(`list: unknown argument ${unknown}; usage: pi-sbx list [--all]`);
		return list(pruneAdapters([]), { all: args.includes("--all"), cwd: process.cwd() }, (line) => console.log(line));
	},
	prune: async (args) => {
		const usage = "usage: pi-sbx prune [--adapter <name>]... [--all | <id>...] [--no-images] [--yes]";
		const named: string[] = [];
		const rest: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const [flag, inline] = args[i].split(/=(.*)/s);
			if (flag !== "--adapter") rest.push(args[i]);
			else {
				const value = inline ?? args[++i];
				if (!value) throw new Error(`prune: --adapter needs a value; ${usage}`);
				named.push(value);
			}
		}
		const unknown = rest.find((a) => a.startsWith("-") && a !== "--all" && a !== "--yes" && a !== "--no-images");
		if (unknown) throw new Error(`prune: unknown option ${unknown}; ${usage}`);
		const ids = rest.filter((a) => !a.startsWith("-"));
		if (ids.length && rest.includes("--all")) throw new Error("prune: give either --all or Sandbox ids, not both");
		const adapters = pruneAdapters(named);
		const tty = process.stdin.isTTY && process.stdout.isTTY;
		return prune(
			adapters,
			{ all: rest.includes("--all"), yes: rest.includes("--yes"), noImages: rest.includes("--no-images"), ids, named: named.length > 0, confirm: tty ? confirm : undefined },
			(line) => console.log(line),
		);
	},
	"github-setup": githubSetup,
	"lambda-microvm-setup": lambdaMicrovmSetup,
	"lizard-setup": lizardSetup,
};

/**
 * The adapters `pi-sbx prune` looks at: those `named` (`--adapter`), else every one reachable from this machine. Without
 * names an unavailable one is left out (daytona without a key, lambda-microvm without its config, lizard without its
 * config or key); a named one that is unavailable, or a name that is no adapter, is an error.
 */
export function pruneAdapters(named: string[]): Record<string, SandboxAdapter> {
	const unknown = named.find((n) => !ADAPTER_NAMES.includes(n));
	if (unknown) throw new Error(`prune: unknown adapter "${unknown}"; expected one of: ${ADAPTER_NAMES.join(", ")}`);
	const config = readConfig();
	/** Why each adapter is unavailable, or undefined when it is available. */
	const missing: Record<string, string | undefined> = {
		daytona: daytonaApiKey() ? undefined : "no Daytona API key: set DAYTONA_API_KEY or daytona-api-key in the pi-sbx config dir",
		"lambda-microvm": config.lambdaMicrovm ? undefined : "not set up: run pi-sbx lambda-microvm-setup",
		lizard: !config.lizard ? "not set up: run pi-sbx lizard-setup" : hasLizardApiKey() ? undefined : "no Lizard API key: set LIZARD_API_KEY or run pi-sbx lizard-setup",
	};
	const unavailable = named.find((n) => missing[n]);
	if (unavailable) throw new Error(`prune: adapter ${unavailable} is unavailable (${missing[unavailable]})`);
	const create: Record<string, () => SandboxAdapter> = {
		docker: createDockerAdapter,
		"docker-dind": createDockerDindAdapter,
		daytona: createDaytonaAdapter,
		"lambda-microvm": createLambdaMicrovmAdapter,
		lizard: createLizardAdapter,
	};
	const chosen = named.length ? [...new Set(named)] : ADAPTER_NAMES.filter((n) => !missing[n]);
	return Object.fromEntries(chosen.map((n) => [n, create[n]()]));
}

async function confirm(question: string): Promise<boolean> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return /^y(es)?$/i.test((await rl.question(question)).trim());
	} finally {
		rl.close();
	}
}

/** pi-sbx's own flags that take a value; they are removed from the arguments given to `pi`. */
const valueFlags = ["--adapter", "--depth", "--profile"];
/** Short forms of pi-sbx's own flags (only `-P x`, without `=`); `-p` stays pi's `--print`. */
const aliases: Record<string, string> = { "-P": "--profile" };
/** pi-sbx's own flags without a value (set to "1" in `flags`). */
const booleanFlags = ["--rebuild", "--recreate"];

/** Splits pi-sbx's own flags (`--adapter x` or `--adapter=x`, `-P x`, `--rebuild`) from the arguments passed to `pi` unchanged. */
function parseArgs(args: string[]): { flags: Record<string, string>; rest: string[] } {
	const flags: Record<string, string> = {};
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const [typed, inline] = args[i].split(/=(.*)/s);
		const name = aliases[args[i]] ?? typed;
		if (booleanFlags.includes(args[i])) flags[args[i]] = "1";
		else if (!valueFlags.includes(name)) rest.push(args[i]);
		else {
			const value = inline ?? args[++i];
			if (!value) throw new Error(`${name} needs a value`);
			flags[name] = value;
		}
	}
	return { flags, rest };
}

/** A `--model <id>:<level>` suffix, with Pi's levels (its `PI_REASONING_LEVEL` docs); model ids may contain `:` too (`llama3:8b`). */
const levelSuffix = /:(off|minimal|low|medium|high|xhigh|max)$/;

/**
 * Flags giving `pi` the model and thinking level of the Pi session whose shell runs pi-sbx, from the variables Pi's
 * `bash` tool sets (`PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`). Typed flags win per field; a resumed or forked
 * session keeps its own.
 */
function inheritedFlags(args: string[], env: NodeJS.ProcessEnv): string[] {
	const given = (...names: string[]) => args.some((a) => names.includes(a.split("=")[0]));
	if (given("-c", "--continue", "-r", "--resume", "--session", "--fork")) return [];
	const { PI_PROVIDER: provider, PI_MODEL: model, PI_REASONING_LEVEL: level } = env;
	const modelValues = args.flatMap((a, i) => (a === "--model" ? [args[i + 1] ?? ""] : a.startsWith("--model=") ? [a.slice("--model=".length)] : []));
	return [
		...(provider && model && !given("--model", "--provider", "--models") ? ["--model", `${provider}/${model}`] : []),
		...(level && !given("--thinking") && !modelValues.some((v) => levelSuffix.test(v)) ? ["--thinking", level] : []),
	];
}

export async function main(args: string[]): Promise<number> {
	const subcommand = subcommands[args[0]];
	if (subcommand) return subcommand(args.slice(1));

	const { flags, rest } = parseArgs(args);
	const adapter = flags["--adapter"];
	if (adapter !== undefined && flags["--profile"] !== undefined) {
		throw new Error("--profile and --adapter cannot be given together: --adapter alone uses the default profile's environment");
	}
	if (adapter !== undefined && !ADAPTER_NAMES.includes(adapter)) {
		throw new Error(`Unknown adapter "${adapter}"; expected one of: ${ADAPTER_NAMES.join(", ")}`);
	}
	const depth = flags["--depth"];
	if (depth !== undefined && !/^[1-9]\d*$/.test(depth)) throw new Error(`--depth needs a positive integer, got "${depth}"`);
	// Pi expands a leading ~ in both variables.
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	const env = {
		...process.env,
		PI_SBX: "1",
		// What was typed; the extension resolves the Sandbox profile and adapter from them and the project config.
		// Always set or cleared, so values inherited from the caller's environment never leak through.
		PI_SBX_ADAPTER: adapter,
		PI_SBX_PROFILE: flags["--profile"],
		// The extension, not the launcher, builds the image.
		PI_SBX_REBUILD: flags["--rebuild"],
		// Replace a resumed session's Sandbox; the extension decides whether a resume needs it.
		PI_SBX_RECREATE: flags["--recreate"],
		// Copied history depth (#9); the extension reads it when it creates a Sandbox.
		...(depth && { PI_SBX_DEPTH: depth }),
		// Sandbox sessions live apart from ordinary ones, so plain `pi -c` never reopens one.
		PI_CODING_AGENT_SESSION_DIR: join(agentDir, "sbx-sessions"),
	};
	// The extension writes here when the session's Sandbox setup failed (it cannot set Pi's exit code itself).
	const temp = mkdtempSync(join(tmpdir(), "pi-sbx-"));
	const failureFile = join(temp, "failure");
	try {
		const code = await runPi([...inheritedFlags(rest, process.env), ...rest], { ...env, PI_SBX_FAILURE_FILE: failureFile });
		if (!existsSync(failureFile)) return code;
		process.stderr.write(readFileSync(failureFile, "utf8"));
		return code || 1;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

function runPi(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn("pi", args, { stdio: "inherit", env });
		// The terminal already sends Ctrl-C to pi (same process group): only keep it from killing pi-sbx.
		const forward = (signal: NodeJS.Signals) => signal !== "SIGINT" && child.kill(signal);
		const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
		for (const signal of signals) process.on(signal, forward);
		child.on("error", (error) => reject(new Error(`Could not start pi: ${error.message}`)));
		child.on("exit", (code, signal) => {
			for (const s of signals) process.off(s, forward);
			// Shell convention for a child killed by a signal.
			resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
		});
	});
}
