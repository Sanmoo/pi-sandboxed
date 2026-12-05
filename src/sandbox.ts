// The session's link to its Sandbox. Every tool operation goes through `run`, which fails closed:
// without a reachable Sandbox it throws, and nothing ever falls back to the host.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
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

export class SandboxConnection {
	readonly adapterName: string;
	private readonly adapters: Record<string, SandboxAdapter>;
	private sandbox?: { adapter: SandboxAdapter; id: string };
	private failure: unknown = new Error("the Sandbox has not been started");

	constructor(adapterName: string, adapters: Record<string, SandboxAdapter>) {
		this.adapterName = adapterName;
		this.adapters = adapters;
	}

	async start(ctx: ExtensionContext): Promise<void> {
		this.setStatus(ctx, "starting");
		try {
			const adapter = this.adapters[this.adapterName];
			if (!adapter) throw new Error(`unknown Sandbox adapter "${this.adapterName}"`);
			const id = await openSandbox(adapter, (line, type = "info") =>
				ctx.hasUI ? ctx.ui.notify(line, type) : process.stderr.write(`${line}\n`),
			);
			this.sandbox = { adapter, id };
			this.setStatus(ctx, "running");
		} catch (error) {
			this.fail(ctx, error);
		}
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
