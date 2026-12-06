// Pi lists loaded skills in the system prompt by host path and tells the agent to read them; in sandbox mode `read`
// and `bash` run in the Sandbox, so each skill's directory is copied there at the same absolute path.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { relative } from "node:path";
import type { ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import type { SandboxConnection } from "./sandbox.ts";
import { setupLog } from "./setup.ts";

/**
 * Mirrors per Sandbox and skill directory (`<sandbox id>\0<baseDir>`), shared with subagent children through
 * `globalThis` (ADR-0002); each settles once sent or warned about, never rejecting.
 * shortcut: a skill edited during the session is not resent until the next pi process; track mtimes if that matters.
 */
const mirrors = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:skill-mirrors")] ??= new Map()) as Map<
	string,
	Promise<void>
>;

/** Copies `baseDirs` from the host (symlinks dereferenced) to the same paths in the Sandbox, as one archive. */
async function send(adapter: SandboxAdapter, id: string, baseDirs: string[]) {
	const paths = baseDirs.map((dir) => relative("/", dir));
	const tar = spawn("tar", ["-c", "-h", "-C", "/", "-f", "-", "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	tar.stderr.on("data", (d: Buffer) => (stderr += d));
	const exited = once(tar, "close");
	exited.catch(() => {}); // awaited below unless the send fails first
	await adapter.send(id, tar.stdout, "/");
	const [code] = await exited;
	if (code !== 0) throw new Error(`tar on the host failed: ${stderr.trim()}`);
}

/**
 * Mirrors the skills not yet in the session's Sandbox in a single send: Daytona's toolbox corrupted uploads sent
 * many at once. Failures are warned about, never thrown.
 */
export async function mirrorSkills(sandbox: SandboxConnection, ctx: ExtensionContext, skills: Skill[]): Promise<void> {
	const baseDirs = [...new Set(skills.map((skill) => skill.baseDir))];
	if (!baseDirs.length) return;
	await sandbox.attempt((adapter, id) => {
		const missing = baseDirs.filter((baseDir) => !mirrors.has(`${id}\0${baseDir}`));
		if (missing.length) {
			const mirror = send(adapter, id, missing).catch((error) =>
				setupLog(ctx)(
					`pi-sbx · skills: could not copy ${missing.join(", ")} into the Sandbox: ${error instanceof Error ? error.message : error}`,
					"warning",
				),
			);
			for (const baseDir of missing) mirrors.set(`${id}\0${baseDir}`, mirror);
		}
		return Promise.all(baseDirs.map((baseDir) => mirrors.get(`${id}\0${baseDir}`)));
	});
}
