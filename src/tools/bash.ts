// `bash` re-registered over the Sandbox adapter's exec.
import {
	type BashOperations,
	createBashToolDefinition,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { githubEnv } from "../github.ts";
import { type SandboxConnection, WORKSPACE } from "../sandbox.ts";

/** Host variables forwarded to the Sandbox: only Pi's session metadata (the host env never crosses). */
const FORWARDED_ENV = ["PI_SESSION_ID", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

export function sandboxBashTool(sandbox: SandboxConnection) {
	const builtin = createBashToolDefinition(WORKSPACE);
	return {
		// Spread the built-in definition to keep its schema, prompt snippet and renderer.
		...builtin,
		async execute(...[toolCallId, params, signal, onUpdate, ctx]: Parameters<typeof builtin.execute>) {
			const remote = createBashToolDefinition(WORKSPACE, { operations: bashOperations(sandbox, ctx) });
			// Built-ins resolve paths against ctx.cwd, the host cwd.
			const sandboxCtx: typeof ctx = Object.create(ctx, { cwd: { value: WORKSPACE } });
			return remote.execute(toolCallId, params, signal, onUpdate, sandboxCtx);
		},
	};
}

export function bashOperations(sandbox: SandboxConnection, ctx: ExtensionContext): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout, env = {} }) {
			const timer = timeout ? AbortSignal.timeout(timeout * 1000) : undefined;
			const signals = [signal, timer].filter((s) => s !== undefined);
			const combined = signals.length > 0 ? AbortSignal.any(signals) : undefined;
			const sandboxEnv = {
				...Object.fromEntries(FORWARDED_ENV.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]]))),
				...githubEnv(ctx.cwd),
			};
			try {
				return await sandbox.run(
					ctx,
					(adapter, id) => adapter.exec(id, command, { cwd, env: sandboxEnv, signal: combined, onData }),
					combined,
				);
			} catch (error) {
				// The messages Pi's bash tool turns into "timed out" / "aborted" results.
				if (timer?.aborted) throw new Error(`timeout:${timeout}`);
				if (signal?.aborted) throw new Error("aborted");
				throw error;
			}
		},
	};
}
