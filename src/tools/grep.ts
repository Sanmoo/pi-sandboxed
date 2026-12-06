// `grep` re-registered to search in the Sandbox: Pi's built-in always runs the host's ripgrep, so its execute
// is replaced. Runs `rg` when the Sandbox has it, else POSIX-ish `grep -r`; both print `path\0line:text`.
import { posix } from "node:path";
import {
	createGrepToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	type GrepToolDetails,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import { type SandboxConnection, WORKSPACE } from "../sandbox.ts";
import { quote } from "../shell.ts";
import { quotedFromRoot, remote } from "./remote.ts";

const DEFAULT_LIMIT = 100;

export function sandboxGrepTool(sandbox: SandboxConnection) {
	const builtin = createGrepToolDefinition(WORKSPACE);
	return {
		...builtin,
		async execute(...[, params, signal, , ctx]: Parameters<typeof builtin.execute>) {
			const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = params;
			const r = remote(sandbox, ctx, signal);
			const searchPath = posix.resolve(WORKSPACE, searchDir || ".");
			const { output: kind } = await r.run(
				`f=${quotedFromRoot(searchPath)}; if [ -d "$f" ]; then echo d; elif [ -e "$f" ]; then echo f; fi`,
			);
			const isDirectory = kind.toString().trim() === "d";
			if (!isDirectory && kind.toString().trim() !== "f") throw new Error(`Path not found: ${searchPath}`);

			const contextValue = context && context > 0 ? Math.floor(context) : 0;
			const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
			const target = quote(isDirectory ? "." : posix.basename(searchPath));
			const rg = ["rg --no-config --null --line-number --with-filename --no-heading --color=never --hidden"];
			// shortcut: POSIX grep takes `glob` as a basename `--include` and the pattern as an ERE, not rg's syntax.
			const grep = ["grep -r -n -H -Z -I --exclude-dir=.git --exclude-dir=node_modules"];
			if (ignoreCase) rg.push("--ignore-case"), grep.push("-i");
			if (literal) rg.push("--fixed-strings");
			grep.push(literal ? "-F" : "-E");
			if (glob) {
				const g = glob.replace(/^(!?)(?:\.\/)+/, "$1");
				rg.push(`--glob ${quote(g)}`);
				grep.push(g.startsWith("!") ? `--exclude=${quote(g.slice(1))}` : `--include=${quote(posix.basename(g))}`);
			}
			if (contextValue > 0) rg.push(`--context ${contextValue}`), grep.push(`-C ${contextValue}`);
			rg.push(`-- ${quote(pattern)} ${target}`), grep.push(`-e ${quote(pattern)} -- ${target}`);
			const { exitCode, output } = await r.run(
				`if command -v rg >/dev/null 2>&1; then ${rg.join(" ")}; else ${grep.join(" ")}; fi`,
				isDirectory ? searchPath : posix.dirname(searchPath),
			);

			const formatPath = (file: string) =>
				isDirectory ? posix.relative(".", file) || posix.basename(file) : posix.basename(file);
			const lines: string[] = [];
			const errors: string[] = [];
			let matchCount = 0;
			let matchLimitReached = false;
			let linesTruncated = false;
			let lastFile: string | undefined;
			for (const line of output.toString("utf8").split("\n")) {
				const nul = line.indexOf("\0");
				const parsed = nul < 0 ? null : /^(\d+)([:-])(.*)$/s.exec(line.slice(nul + 1));
				if (!parsed) {
					if (line && line !== "--") errors.push(line);
					continue;
				}
				const file = line.slice(0, nul);
				const isMatch = parsed[2] === ":";
				if (matchCount >= effectiveLimit && (isMatch || file !== lastFile)) {
					matchLimitReached ||= isMatch;
					if (matchLimitReached) break;
					continue;
				}
				const { text, wasTruncated } = truncateLine(parsed[3]!.replace(/\r$/, ""));
				linesTruncated ||= wasTruncated;
				lines.push(`${formatPath(file)}${parsed[2]}${parsed[1]}${parsed[2]} ${text}`);
				lastFile = file;
				if (isMatch) matchCount++;
			}

			if (matchCount === 0) {
				if (exitCode !== 0 && exitCode !== 1) throw new Error(errors.join("\n") || `grep exited with ${exitCode}`);
				return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };
			}
			const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			let text = truncation.content;
			const details: GrepToolDetails = {};
			const notices: string[] = [];
			if (matchLimitReached) {
				notices.push(
					`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
				);
				details.matchLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (linesTruncated) {
				notices.push("Some lines truncated. Use read tool to see full lines");
				details.linesTruncated = true;
			}
			if (notices.length > 0) text += `\n\n[${notices.join(". ")}]`;
			return {
				content: [{ type: "text" as const, text }],
				details: Object.keys(details).length > 0 ? details : undefined,
			};
		},
	};
}
