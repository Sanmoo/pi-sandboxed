// `read`, `write`, `edit`, `ls` and `find` re-registered over operations that run in the Sandbox.
import { posix } from "node:path";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionContext,
	type FindOperations,
	type LsOperations,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { type SandboxConnection, WORKSPACE } from "../sandbox.ts";
import { quotedFromRoot, type Remote, remote } from "./remote.ts";

type Definition = { execute: (...args: any[]) => Promise<any> };

/** A built-in tool whose operations go to the Sandbox; per call, so each call tracks its own reachability. */
function overBuiltin<O, D extends Definition>(
	sandbox: SandboxConnection,
	create: (cwd: string, options?: { operations?: O }) => D,
	operations: (r: Remote) => O,
): D {
	const builtin = create(WORKSPACE);
	return {
		// Spread the built-in definition to keep its schema, prompt snippet and renderer.
		...builtin,
		async execute(...[toolCallId, params, signal, onUpdate, ctx]: Parameters<D["execute"]>) {
			const r = remote(sandbox, ctx as ExtensionContext, signal);
			const tool = create(WORKSPACE, { operations: operations(r) });
			// Built-ins resolve paths against ctx.cwd, the host cwd.
			const sandboxCtx = Object.create(ctx, { cwd: { value: WORKSPACE } });
			return r.settle(tool.execute(toolCallId, params, signal, onUpdate, sandboxCtx));
		},
	};
}

const test = async (r: Remote, flags: string[], path: string) =>
	(await r.run(flags.map((flag) => `test ${flag} ${quotedFromRoot(path)}`).join(" && "))).exitCode === 0;

async function readFile(r: Remote, path: string) {
	const { exitCode, output } = await r.run(`cat -- ${quotedFromRoot(path)} 2>/dev/null`);
	if (exitCode !== 0) throw Object.assign(new Error(`ENOENT: cannot read '${path}'`), { code: "ENOENT" });
	return output;
}

async function access(r: Remote, path: string, flags: string[]) {
	if (!(await test(r, flags, path))) {
		throw Object.assign(new Error(`EACCES: cannot access '${path}'`), { code: "EACCES" });
	}
}

/** Image types the model accepts, sniffed from the first bytes (Pi's own sniffer only reads host files). */
function imageMimeType(head: Buffer) {
	if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
	if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	const ascii = head.subarray(0, 12).toString("latin1");
	if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
	if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
	return null;
}

export function sandboxReadTool(sandbox: SandboxConnection) {
	return overBuiltin(sandbox, createReadToolDefinition, (r): ReadOperations => {
		// The sniff and the read share one transfer.
		let cached: { path: string; content: Promise<Buffer> } | undefined;
		const read = (path: string) => {
			if (cached?.path !== path) cached = { path, content: readFile(r, path) };
			return cached.content;
		};
		return {
			access: (path) => access(r, path, ["-r"]),
			readFile: read,
			detectImageMimeType: async (path) => imageMimeType(await read(path)),
		};
	});
}

export function sandboxWriteTool(sandbox: SandboxConnection) {
	return overBuiltin(
		sandbox,
		createWriteToolDefinition,
		(r): WriteOperations => ({
			writeFile: (path, content) => r.writeFile(path, content),
			async mkdir(dir) {
				const { exitCode, output } = await r.run(`mkdir -p -- ${quotedFromRoot(dir)}`);
				if (exitCode !== 0) throw new Error(`Cannot create ${dir}: ${output.toString().trim()}`);
			},
		}),
	);
}

export function sandboxEditTool(sandbox: SandboxConnection) {
	const tool = overBuiltin(
		sandbox,
		createEditToolDefinition,
		(r): EditOperations => ({
			access: (path) => access(r, path, ["-r", "-w"]),
			readFile: (path) => readFile(r, path),
			writeFile: (path, content) => r.writeFile(path, content),
		}),
	);
	const { renderCall } = tool;
	return {
		...tool,
		// Pi previews the diff from the host's file once the args are complete: missing or stale there, it flashes as an
		// error until the result's diff replaces it. A preview read from the Sandbox could race the edit itself, so none.
		renderCall: (args, theme, context) => renderCall!(args, theme, Object.create(context, { argsComplete: { value: false } })),
	} satisfies typeof tool;
}

export function sandboxLsTool(sandbox: SandboxConnection) {
	return overBuiltin(sandbox, createLsToolDefinition, (r): LsOperations => {
		// readdir learns every entry's type in one command; Pi then stats each entry, answered from here.
		const directories = new Map<string, boolean>();
		return {
			exists: (path) => test(r, ["-e"], path),
			async stat(path) {
				let isDirectory = directories.get(path);
				if (isDirectory === undefined) {
					const { output } = await r.run(
						`f=${quotedFromRoot(path)}; if [ -d "$f" ]; then echo d; elif [ -e "$f" ] || [ -L "$f" ]; then echo f; fi`,
					);
					const type = output.toString().trim();
					if (!type) throw Object.assign(new Error(`ENOENT: no such file '${path}'`), { code: "ENOENT" });
					isDirectory = type === "d";
				}
				return { isDirectory: () => isDirectory };
			},
			async readdir(path) {
				const { exitCode, output } = await r.run(
					`cd -- ${quotedFromRoot(path)} || exit 1; for f in * .[!.]* ..?*; do` +
						` if [ -d "$f" ]; then printf 'd%s\\0' "$f"; elif [ -e "$f" ] || [ -L "$f" ]; then printf 'f%s\\0' "$f"; fi; done`,
				);
				if (exitCode !== 0) throw new Error(`cannot read directory ${path}`);
				return splitNul(output).map((entry) => {
					const name = entry.slice(1);
					directories.set(posix.join(path, name), entry[0] === "d");
					return name;
				});
			},
		};
	});
}

/** Lists everything under the search directory (fd when present, else POSIX find) and globs it here. */
const LIST_FILES = [
	"if command -v fd >/dev/null 2>&1; then fd -0 --hidden --color=never --exclude .git --exclude node_modules;",
	"elif command -v fdfind >/dev/null 2>&1; then fdfind -0 --hidden --color=never --exclude .git --exclude node_modules;",
	"else find . -mindepth 1 \\( -name .git -o -name node_modules \\) -prune -o -print0; fi",
].join(" ");

export function sandboxFindTool(sandbox: SandboxConnection) {
	return overBuiltin(
		sandbox,
		createFindToolDefinition,
		(r): FindOperations => ({
			exists: (path) => test(r, ["-e"], path),
			async glob(pattern, cwd, { limit }) {
				// shortcut: lists the whole tree and matches here; push the glob into fd/find if large trees get slow.
				const { exitCode, output } = await r.run(LIST_FILES, cwd);
				if (exitCode !== 0) throw new Error(`find failed: ${output.toString().trim()}`);
				const matches = globMatcher(pattern, cwd);
				const results: string[] = [];
				for (const entry of splitNul(output)) {
					const path = entry.replace(/^\.\//, "");
					if (matches(path.replace(/\/$/, ""))) results.push(path);
					if (results.length >= limit) break;
				}
				return results;
			},
		}),
	);
}

/**
 * Matches a path relative to `root` the way Pi's find does with fd: a pattern without `/` matches the basename at
 * any depth, a relative path pattern is anchored at `root`, `*` matches dotfiles, all-lowercase means ignore case.
 */
function globMatcher(pattern: string, root: string) {
	const glob = pattern.replace(/^(?:\.\/)+/, "");
	const regex = new RegExp(`^${globToRegex(glob)}$`, glob === glob.toLowerCase() ? "i" : "");
	if (!glob.includes("/")) return (path: string) => regex.test(posix.basename(path));
	if (posix.isAbsolute(glob)) return (path: string) => regex.test(posix.join(root, path));
	return (path: string) => regex.test(path);
}

function globToRegex(glob: string) {
	let out = "";
	let braces = 0;
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (glob.startsWith("**/", i)) {
			out += "(?:.*/)?";
			i += 2;
		} else if (glob.startsWith("**", i)) {
			out += ".*";
			i += 1;
		} else if (c === "*") out += "[^/]*";
		else if (c === "?") out += "[^/]";
		else if (c === "{") {
			out += "(?:";
			braces++;
		} else if (c === "}" && braces > 0) {
			out += ")";
			braces--;
		} else if (c === "," && braces > 0) out += "|";
		else if (c === "[") {
			const end = glob.indexOf("]", i + 2);
			if (end < 0) out += "\\[";
			else {
				out += `[${glob.slice(i + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\")}]`;
				i = end;
			}
		} else out += c.replace(/[.+^$|(){}\\]/g, "\\$&");
	}
	return out;
}

const splitNul = (output: Buffer) => output.toString("utf8").split("\0").filter(Boolean);
