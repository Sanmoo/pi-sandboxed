// Pi's system prompt points the agent at host paths: each loaded skill's directory, and Pi's own docs (`<docs>`).
// In sandbox mode `read` and `bash` run in the Sandbox, so those paths are copied there at the same absolute path.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { type ExtensionContext, getDocsPath, getExamplesPath, getReadmePath, type Skill } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import type { SandboxConnection } from "./sandbox.ts";
import { setupLog } from "./setup.ts";

/**
 * Mirrors per Sandbox and host path (`<adapter>\0<sandbox id>\0<path>`), shared with subagent children through `globalThis`
 * (ADR-0002); each settles once sent or warned about, never rejecting.
 * shortcut: a path edited during the session (a skill, or Pi updated) is not resent until the next pi process; track mtimes if that matters.
 */
const mirrors = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:host-mirrors")] ??= new Map()) as Map<
	string,
	Promise<void>
>;

/** Copies `paths` (files or directories) from the host, symlinks dereferenced, to the same paths in the Sandbox, as one archive. */
async function send(adapter: SandboxAdapter, id: string, paths: string[]) {
	const relativePaths = paths.map((path) => relative("/", path));
	const tar = spawn("tar", ["-c", "-h", "-C", "/", "-f", "-", "--", ...relativePaths], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	tar.stderr.on("data", (d: Buffer) => (stderr += d));
	const exited = once(tar, "close");
	exited.catch(() => {}); // awaited below unless the send fails first
	// A send that fails stops reading: kill tar, or it blocks on a full pipe and keeps pi alive.
	await adapter.send(id, tar.stdout, "/").catch((error) => {
		tar.kill();
		throw error;
	});
	const [code] = await exited;
	if (code !== 0) throw new Error(`tar on the host failed: ${stderr.trim()}`);
}

/** The host paths the prompt tells the agent to read: skill directories, plus Pi's docs when the prompt has `<docs>`. */
function promptedPaths(systemPrompt: string, skills: Skill[]) {
	const docs = systemPrompt.includes(getDocsPath()) ? [getReadmePath(), getDocsPath(), getExamplesPath()] : [];
	return { skills: [...new Set(skills.map((skill) => skill.baseDir))], docs };
}

/**
 * Mirrors the prompted paths not yet in the session's Sandbox in a single send: Daytona's toolbox corrupted uploads
 * sent many at once. A docs path missing on the host is warned about and skipped. Failures are warned about, never thrown.
 */
export async function mirrorPromptedPaths(
	sandbox: SandboxConnection,
	ctx: ExtensionContext,
	systemPrompt: string,
	skills: Skill[],
): Promise<void> {
	const paths = promptedPaths(systemPrompt, skills);
	const all = [...paths.skills, ...paths.docs];
	if (!all.length) return;
	const warn = setupLog(ctx);
	await sandbox.attempt((adapter, id, ready) => {
		const key = (path: string) => `${adapter.name}\0${id}\0${path}`;
		const missing = all.filter((path) => !mirrors.has(key(path)));
		const absent = paths.docs.filter((path) => missing.includes(path) && !existsSync(path));
		for (const path of absent) {
			warn(`pi-sbx · docs: ${path} does not exist on the host; it is not copied into the Sandbox`, "warning");
			mirrors.set(key(path), Promise.resolve());
		}
		const toSend = missing.filter((path) => !absent.includes(path));
		if (toSend.length) {
			const mirror = ready().then(() => send(adapter, id, toSend)).catch((error) =>
				warn(
					`pi-sbx · could not copy ${toSend.join(", ")} into the Sandbox: ${error instanceof Error ? error.message : error}`,
					"warning",
				),
			);
			for (const path of toSend) mirrors.set(key(path), mirror);
		}
		return Promise.all(all.map((path) => mirrors.get(key(path))));
	});
}
