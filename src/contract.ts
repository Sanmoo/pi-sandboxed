// The Contract check: one command in a new Sandbox that finds the missing required tools and the optional CLIs.
import type { SandboxAdapter } from "./adapter.ts";

/** Tools every Sandbox environment must provide; an adapter adds its own (`SandboxAdapter.contract`). */
export const CONTRACT = ["sh", "bash", "git", "tar", "find", "grep"];
/** Known CLIs the agent is told about when the Sandbox has them. */
export const OPTIONAL_CLIS = ["rg", "fd", "docker", "gh", "codegraph"];

const DONE = "pi-sbx-contract-done";

/** Runs the check in Sandbox `id`; throws listing every missing Contract tool, else returns the optional CLIs found. */
export async function checkContract(adapter: SandboxAdapter, id: string): Promise<string[]> {
	const required = [...CONTRACT, ...(adapter.contract ?? [])];
	const has = (tool: string) => `command -v ${tool} >/dev/null 2>&1`;
	const command = [
		...required.map((tool) => `${has(tool)} || echo "missing ${tool}"`),
		...OPTIONAL_CLIS.map((tool) => `${has(tool)} && echo "optional ${tool}"`),
		`echo ${DONE}`,
	].join("; ");
	let out = "";
	await adapter.exec(id, command, { cwd: "/", env: {}, onData: (d) => (out += d) });
	const lines = out.split("\n");
	// Commands run with bash: without it (or the shell the adapter runs it from) nothing else can be checked.
	const missing = lines.includes(DONE) ? pick(lines, "missing") : ["sh or bash (needed to run the check)"];
	if (missing.length) throw new Error(`the Sandbox environment does not meet the Contract; missing: ${missing.join(", ")}`);
	return pick(lines, "optional");
}

const pick = (lines: string[], kind: string) =>
	lines.filter((line) => line.startsWith(`${kind} `)).map((line) => line.slice(kind.length + 1));
