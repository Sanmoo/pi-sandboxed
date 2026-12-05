// The session's link to its Sandbox. Every tool operation goes through `run`, which fails closed:
// without a reachable Sandbox it throws, and nothing ever falls back to the host.
import { isAbsolute } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import { checkoutSource } from "./checkout.ts";
import { openSandbox } from "./setup.ts";

/** Where the checkout lives inside every Sandbox. */
export const WORKSPACE = "/workspace";
export const STATUS_KEY = "pi-sbx";

export type SandboxStatus = "starting" | "running" | "unreachable";

export class SandboxUnreachableError extends Error {
	constructor(adapterName: string, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		super(`Sandbox unreachable (adapter ${adapterName}): ${reason}. Nothing was run on the host.`, { cause });
	}
}

interface SandboxHandle {
	adapter: SandboxAdapter;
	id: string;
	/** Optional CLIs the Contract check found in the Sandbox (#13's context block reads them). */
	optionalClis: string[];
}

/**
 * Sandbox of each live session in this process, keyed by session id (ADR-0002). The root publishes its own;
 * a subagent child, which shares only `globalThis` with it, finds the root's here and registers it as well.
 */
const sessions = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:sessions")] ??= new Map()) as Map<
	string,
	SandboxHandle
>;

/** The parent session id of a subagent child; `/fork` and `/new` record a session file path there instead. */
function parentSessionId(ctx: ExtensionContext): string | undefined {
	const parent = ctx.sessionManager.getHeader()?.parentSession;
	return parent && !isAbsolute(parent) ? parent : undefined;
}

export class SandboxConnection {
	readonly adapterName: string;
	private readonly adapters: Record<string, SandboxAdapter>;
	private sandbox?: SandboxHandle;
	private failure: unknown = new Error("the Sandbox has not been started");

	constructor(adapterName: string, adapters: Record<string, SandboxAdapter>) {
		this.adapterName = adapterName;
		this.adapters = adapters;
	}

	/** Optional CLIs found in the session's Sandbox; undefined while it is not reachable. */
	get optionalClis(): string[] | undefined {
		return this.sandbox?.optionalClis;
	}

	async start(ctx: ExtensionContext): Promise<void> {
		this.setStatus(ctx, "starting");
		try {
			const parentId = parentSessionId(ctx);
			this.sandbox = parentId === undefined ? await this.create(ctx) : this.parentSandbox(parentId);
			sessions.set(ctx.sessionManager.getSessionId(), this.sandbox);
			this.setStatus(ctx, "running");
		} catch (error) {
			this.fail(ctx, error);
		}
	}

	private async create(ctx: ExtensionContext): Promise<SandboxHandle> {
		const adapter = this.adapters[this.adapterName];
		if (!adapter) throw new Error(`unknown Sandbox adapter "${this.adapterName}"`);
		const opened = await openSandbox(
			adapter,
			(line, type = "info") => (ctx.hasUI ? ctx.ui.notify(line, type) : process.stderr.write(`${line}\n`)),
			ctx.cwd,
			checkoutSource(ctx.cwd),
		);
		return { adapter, ...opened };
	}

	/** A child never creates a Sandbox: it uses the root's or none. */
	private parentSandbox(parentId: string): SandboxHandle {
		const sandbox = sessions.get(parentId);
		// shortcut: no fallback to the Sandbox record in the parent's session file (ADR-0002) until #11 writes it.
		if (!sandbox) throw new Error(`parent session ${parentId} has no Sandbox in this process`);
		return sandbox;
	}

	/** Runs `operation` against the Sandbox; any failure other than an abort means the Sandbox is unreachable. */
	async run<T>(
		ctx: ExtensionContext,
		operation: (adapter: SandboxAdapter, id: string) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		if (!this.sandbox) throw new SandboxUnreachableError(this.adapterName, this.failure);
		try {
			return await operation(this.sandbox.adapter, this.sandbox.id);
		} catch (error) {
			if (signal?.aborted) throw error;
			this.fail(ctx, error);
			throw new SandboxUnreachableError(this.adapterName, error);
		}
	}

	private fail(ctx: ExtensionContext, error: unknown) {
		this.failure = error;
		this.setStatus(ctx, "unreachable");
	}

	private setStatus(ctx: ExtensionContext, status: SandboxStatus) {
		ctx.ui.setStatus(STATUS_KEY, `sbx · ${this.adapterName} · ${status}`);
	}
}
