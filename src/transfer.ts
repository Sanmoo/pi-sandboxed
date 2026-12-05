// File transfer between the host and the Sandbox (#16). The model can only ask: every upload request and download
// offer waits for the user's approval in the root session's UI (ADR-0002), and with no such UI it is refused.
// The user's own /sbx-upload and /sbx-download need no approval.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, createWriteStream } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type SandboxConnection, WORKSPACE } from "./sandbox.ts";
import { fromRoot, remote } from "./tools/remote.ts";

const execFileP = promisify(execFile);
const APPROVE = "Approve";
const CHANGE = "Change path";
const DECLINE = "Decline";

/** The UI of each live root session in this process, keyed by session id: children's requests are approved there. */
const rootUis = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:root-ui")] ??= new Map()) as Map<
	string,
	ExtensionUIContext
>;
/** Pending dialogs per UI, so parallel subagents ask one at a time. */
const dialogQueues = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:dialog-queue")] ??=
	new WeakMap()) as WeakMap<object, Promise<unknown>>;

/** Same rule as sandbox.ts: `/fork` and `/new` store a file path in `parentSession`, a subagent its parent's id. */
function parentSessionId(ctx: ExtensionContext): string | undefined {
	const parent = ctx.sessionManager.getHeader()?.parentSession;
	return parent && !isAbsolute(parent) ? parent : undefined;
}

function approvalUi(ctx: ExtensionContext): ExtensionUIContext | undefined {
	const parent = parentSessionId(ctx);
	if (parent !== undefined) return rootUis.get(parent);
	return ctx.hasUI ? ctx.ui : undefined;
}

/** Runs `dialogs` once the UI's earlier dialogs are done. */
function serialized<T>(ui: ExtensionUIContext, dialogs: () => Promise<T>): Promise<T> {
	const next = (dialogQueues.get(ui) ?? Promise.resolve()).then(dialogs);
	dialogQueues.set(ui, next.catch(() => {}));
	return next;
}

/** Asks approve / change path / decline; resolves with the (possibly changed) path, or undefined if declined. */
async function approve(ui: ExtensionUIContext, title: string, path: string, changeTitle: string) {
	const choice = await ui.select(title, [APPROVE, CHANGE, DECLINE]);
	if (choice === APPROVE) return path;
	if (choice === CHANGE) return (await ui.input(changeTitle, path))?.trim() || undefined;
	return undefined;
}

const hostPath = (ctx: ExtensionContext, path: string) =>
	resolve(ctx.cwd, path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const sandboxPath = (path: string) => posix.resolve(WORKSPACE, path);
const exists = (path: string) => lstat(path).then(() => true, () => false);

/** Copies the host file or directory `source` into the Sandbox directory `destination`; returns its Sandbox path. */
async function upload(sandbox: SandboxConnection, ctx: ExtensionContext, source: string, destination: string, signal?: AbortSignal) {
	const name = basename(source);
	if (!name) throw new Error(`Refusing to upload ${source}`);
	await access(source, constants.R_OK);
	const tar = spawn("tar", ["-c", "-C", dirname(source), "-f", "-", name], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	tar.stderr.on("data", (d: Buffer) => (stderr += d));
	const exited = once(tar, "close");
	exited.catch(() => {}); // awaited below unless the send fails first
	await sandbox.run(ctx, (adapter, id) => adapter.send(id, tar.stdout, destination), signal);
	const [code] = await exited;
	if (code !== 0) throw new Error(`tar on the host failed for ${source}: ${stderr.trim()}`);
	return posix.join(destination, name);
}

/** Fails unless `source` exists in the Sandbox. */
async function requireInSandbox(sandbox: SandboxConnection, ctx: ExtensionContext, source: string, signal?: AbortSignal) {
	const { exitCode } = await remote(sandbox, ctx, signal).run(`test -e ${fromRoot(source)} || test -L ${fromRoot(source)}`);
	if (exitCode !== 0) throw new Error(`${source} does not exist in the Sandbox`);
}

/**
 * Writes the Sandbox file or directory `source` to the host path `target`, replacing what is there. The Sandbox is
 * untrusted: the archive is checked and extracted into a private staging dir, links and special files are dropped
 * and modes masked before anything reaches `target`. Returns the dropped paths.
 */
async function download(sandbox: SandboxConnection, ctx: ExtensionContext, source: string, target: string, signal?: AbortSignal) {
	const name = posix.basename(source);
	if (!name) throw new Error(`Refusing to download ${source}`);
	const staging = await mkdtemp(join(tmpdir(), "pi-sbx-download-"));
	try {
		const archive = join(staging, "archive.tar");
		await sandbox.run(
			ctx,
			async (adapter, id) => pipeline(await adapter.receive(id, source), createWriteStream(archive, { mode: 0o600 })),
			signal,
		);
		const { stdout } = await execFileP("tar", ["-tf", archive], { maxBuffer: 256 * 1024 * 1024 });
		for (const entry of stdout.split("\n").filter(Boolean)) {
			const parts = entry.split("/");
			if (entry.startsWith("/") || parts.includes("..") || parts[0] !== name) {
				throw new Error(`Refusing a Sandbox archive with an unsafe entry: ${entry}`);
			}
		}
		const out = join(staging, "out");
		await mkdir(out);
		await execFileP("tar", ["-xf", archive, "-C", out, "--no-same-owner", "--no-same-permissions"]);
		const dropped: string[] = [];
		const sanitize = async (path: string) => {
			const info = await lstat(path);
			if (info.isDirectory()) {
				for (const entry of await readdir(path)) await sanitize(join(path, entry));
			} else if (!info.isFile()) {
				dropped.push(relative(out, path));
				await rm(path, { force: true });
			} else {
				if (info.nlink > 1) {
					// Break hardlinks so nothing below can reach another inode.
					const data = await readFile(path);
					await rm(path);
					await writeFile(path, data, { flag: "wx" });
				}
				await chmod(path, info.mode & 0o755); // no setuid/setgid/sticky, no group/world write
			}
		};
		await sanitize(join(out, name));
		await mkdir(dirname(target), { recursive: true });
		await rm(target, { recursive: true, force: true });
		await cp(join(out, name), target, { recursive: true });
		return dropped;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

const droppedNote = (dropped: string[]) =>
	dropped.length ? ` Skipped ${dropped.length} link(s) or special file(s): ${dropped.join(", ")}.` : "";
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

/** Splits command arguments on spaces, keeping "quoted parts" together. */
const splitArgs = (args: string) => (args.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, "$2"));

function noApprover(what: string, command: string) {
	return new Error(
		`No user can approve this ${what} (the user's session has no UI), so nothing was transferred. ` +
			`The user can run ${command} themselves.`,
	);
}

export function registerTransfer(pi: ExtensionAPI, sandbox: SandboxConnection) {
	pi.on("session_start", (_event, ctx) => {
		if (parentSessionId(ctx) === undefined && ctx.hasUI) rootUis.set(ctx.sessionManager.getSessionId(), ctx.ui);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		rootUis.delete(ctx.sessionManager.getSessionId());
	});

	pi.registerTool({
		name: "request_upload",
		label: "Request upload",
		description:
			"Ask the user to copy a file or directory from their computer (the host) into the Sandbox. The user sees " +
			"your reason and approves, picks a different path, or declines. This is the only way to get host files " +
			"that are not already in the Sandbox.",
		promptSnippet: "Ask the user to upload a file or directory from their computer into the Sandbox",
		parameters: Type.Object({
			path: Type.String({ description: "File or directory on the user's computer (relative to their working directory)" }),
			reason: Type.String({ description: "Why you need it (shown to the user)" }),
			destination: Type.Optional(Type.String({ description: `Sandbox directory to put it in (default ${WORKSPACE})` })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const ui = approvalUi(ctx);
			if (!ui) throw noApprover("upload", "/sbx-upload");
			const destination = sandboxPath(params.destination ?? WORKSPACE);
			const who = parentSessionId(ctx) === undefined ? "The agent" : "A subagent";
			const proposed = hostPath(ctx, params.path);
			const chosen = await serialized(ui, () =>
				approve(
					ui,
					`${who} asks to upload ${proposed} from your computer into the Sandbox at ${destination}.\nReason: ${params.reason}`,
					proposed,
					"Host path to upload",
				),
			);
			if (!chosen) return text("The user declined the upload; nothing was transferred.");
			const uploaded = await upload(sandbox, ctx, hostPath(ctx, chosen), destination, signal);
			return text(`The user approved the upload; it is at ${uploaded} in the Sandbox.`);
		},
	});

	pi.registerTool({
		name: "offer_download",
		label: "Offer download",
		description:
			"Offer the user a file or directory from the Sandbox to save on their computer (the host). The user " +
			"approves, picks a different destination, or declines. Use it for results that are not commits.",
		promptSnippet: "Offer the user a file or directory from the Sandbox to download to their computer",
		parameters: Type.Object({
			path: Type.String({ description: `File or directory in the Sandbox (relative to ${WORKSPACE})` }),
			reason: Type.String({ description: "What it is (shown to the user)" }),
			destination: Type.Optional(
				Type.String({ description: "Directory on the user's computer to save it in (default: their working directory)" }),
			),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const ui = approvalUi(ctx);
			if (!ui) throw noApprover("download", "/sbx-download");
			const source = sandboxPath(params.path);
			await requireInSandbox(sandbox, ctx, source, signal);
			const who = parentSessionId(ctx) === undefined ? "The agent" : "A subagent";
			const proposed = hostPath(ctx, params.destination ?? ".");
			const target = await serialized(ui, async () => {
				const dir = await approve(
					ui,
					`${who} offers ${source} from the Sandbox, to save in ${proposed} on your computer.\n${params.reason}`,
					proposed,
					"Host directory to save it in",
				);
				if (!dir) return undefined;
				const target = join(hostPath(ctx, dir), posix.basename(source));
				if (!(await exists(target))) return target;
				const replace = await ui.confirm(`Replace ${target}?`, `It exists and would be replaced by ${source} from the Sandbox.`);
				return replace ? target : undefined;
			});
			if (!target) return text("The user declined the download; nothing was written on their computer.");
			const dropped = await download(sandbox, ctx, source, target, signal);
			return text(`The user saved ${source} to ${target} on their computer.${droppedNote(dropped)}`);
		},
	});

	pi.registerCommand("sbx-upload", {
		description: `Copy a host file or directory into the Sandbox: /sbx-upload <host path> [sandbox dir, default ${WORKSPACE}]`,
		handler: async (args, ctx) => {
			const [source, destination = WORKSPACE] = splitArgs(args);
			if (!source) return ctx.ui.notify("Usage: /sbx-upload <host path> [sandbox dir]", "warning");
			try {
				const uploaded = await upload(sandbox, ctx, hostPath(ctx, source), sandboxPath(destination));
				ctx.ui.notify(`Uploaded to ${uploaded} in the Sandbox`, "info");
			} catch (error) {
				ctx.ui.notify(`Upload failed: ${error instanceof Error ? error.message : error}`, "error");
			}
		},
	});

	pi.registerCommand("sbx-download", {
		description: "Copy a Sandbox file or directory to the host: /sbx-download <sandbox path> [host dir, default cwd]",
		handler: async (args, ctx) => {
			const [path, destination = "."] = splitArgs(args);
			if (!path) return ctx.ui.notify("Usage: /sbx-download <sandbox path> [host dir]", "warning");
			try {
				const source = sandboxPath(path);
				await requireInSandbox(sandbox, ctx, source);
				const target = join(hostPath(ctx, destination), posix.basename(source));
				if ((await exists(target)) && !(await ctx.ui.confirm(`Replace ${target}?`, `It exists and would be replaced by ${source} from the Sandbox.`))) {
					return ctx.ui.notify("Download cancelled", "info");
				}
				const dropped = await download(sandbox, ctx, source, target);
				ctx.ui.notify(`Downloaded ${source} to ${target}.${droppedNote(dropped)}`, "info");
			} catch (error) {
				ctx.ui.notify(`Download failed: ${error instanceof Error ? error.message : error}`, "error");
			}
		},
	});
}
