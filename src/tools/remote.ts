// Shell plumbing shared by the file tools: every operation is a command run through the Sandbox adapter.
import { posix } from "node:path";
import { Readable } from "node:stream";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "../adapter.ts";
import { type SandboxConnection, SandboxUnreachableError } from "../sandbox.ts";
import { quote } from "../shell.ts";


/**
 * A Sandbox path relative to `/`, shell-quoted. Commands run with cwd `/` and name paths this way, which keeps them inside
 * the Sandbox for adapters that map paths (the test double) and is the same file everywhere else.
 */
export const quotedFromRoot = (absolutePath: string) => quote(posix.relative("/", absolutePath) || ".");

export interface Remote {
	/** Runs a command with bash in the Sandbox; resolves with its exit code and stdout (plus stderr unless redirected). */
	run(command: string, cwd?: string): Promise<{ exitCode: number | null; output: Buffer }>;
	/** Writes `content` to the file at `absolutePath` in the Sandbox, keeping an existing file's mode and owner. */
	writeFile(absolutePath: string, content: string | Buffer): Promise<void>;
	/**
	 * Settles a built-in tool's execution: if the Sandbox was unreachable during it, that error wins over whatever
	 * the built-in made of the failed operation (e.g. "File not found").
	 */
	settle<T>(execution: Promise<T>): Promise<T>;
}

export function remote(sandbox: SandboxConnection, ctx: ExtensionContext, signal?: AbortSignal): Remote {
	let unreachable: SandboxUnreachableError | undefined;
	const through = async <T>(operation: (adapter: SandboxAdapter, id: string) => Promise<T>) => {
		try {
			return await sandbox.run(ctx, operation, signal);
		} catch (error) {
			if (error instanceof SandboxUnreachableError) unreachable ??= error;
			throw error;
		}
	};

	const run: Remote["run"] = async (command, cwd = "/") => {
		const chunks: Buffer[] = [];
		const { exitCode } = await through((adapter, id) =>
			adapter.exec(id, command, { cwd, env: {}, signal, onData: (d) => chunks.push(d) }),
		);
		return { exitCode, output: Buffer.concat(chunks) };
	};

	return {
		run,
		async writeFile(absolutePath, content) {
			const temp = `.pi-sbx-write-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			// In /tmp, not beside the file: a Sandbox whose commands are not root could not remove it from a directory
			// it may not write to.
			await through((adapter, id) => adapter.send(id, Readable.from([tarFile(temp, Buffer.from(content))]), "/tmp"));
			// `cat >` instead of `mv` so an existing file keeps its inode, mode and owner.
			const tempPath = quotedFromRoot(posix.join("/tmp", temp));
			const { exitCode, output } = await run(
				`cat ${tempPath} > ${quotedFromRoot(absolutePath)}; s=$?; rm -f ${tempPath}; exit $s`,
			);
			if (exitCode !== 0) throw new Error(`Cannot write ${absolutePath}: ${output.toString().trim()}`);
		},
		async settle(execution) {
			try {
				const result = await execution;
				if (unreachable) throw unreachable;
				return result;
			} catch (error) {
				throw unreachable ?? error;
			}
		},
	};
}

/** A tar archive holding one regular file (ustar; `name` must fit in 100 bytes). */
function tarFile(name: string, content: Buffer): Buffer {
	const header = Buffer.alloc(512);
	const field = (offset: number, length: number, value: string) => header.write(value, offset, length, "utf8");
	const octal = (offset: number, length: number, value: number) =>
		field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
	field(0, 100, name);
	octal(100, 8, 0o644);
	octal(108, 8, 0);
	octal(116, 8, 0);
	octal(124, 12, content.length);
	octal(136, 12, Math.floor(Date.now() / 1000));
	field(148, 8, " ".repeat(8)); // checksum is computed with its own field as spaces
	field(156, 1, "0");
	field(257, 8, "ustar\u000000");
	const checksum = header.reduce((sum, byte) => sum + byte, 0);
	field(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
	const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
	return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}
