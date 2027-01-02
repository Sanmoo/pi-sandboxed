// `bash` re-registered over the Sandbox adapter's exec.
import {
	type BashOperations,
	createBashToolDefinition,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { githubEnv } from "../github.ts";
import { type SandboxAccess, WORKSPACE } from "../sandbox.ts";

/** Host variables forwarded to the Sandbox: only Pi's session metadata (the host env never crosses). */
const FORWARDED_ENV = ["PI_SESSION_ID", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

export function sandboxBashTool(sandbox: SandboxAccess) {
	const builtin = createBashToolDefinition(WORKSPACE);
	return {
		// Spread the built-in definition to keep its schema, prompt snippet and renderer.
		...builtin,
		async execute(...[toolCallId, params, signal, onUpdate, ctx]: Parameters<typeof builtin.execute>) {
			const remote = createBashToolDefinition(WORKSPACE, { operations: bashOperations(sandbox, ctx) });
			// Built-ins resolve paths against ctx.cwd, the host cwd.
			const sandboxCtx: typeof ctx = Object.create(ctx, { cwd: { value: WORKSPACE } });
			return withMissingBinaryHint(await remote.execute(toolCallId, params, signal, onUpdate, sandboxCtx));
		},
	};
}

type BashResult = Awaited<ReturnType<ReturnType<typeof createBashToolDefinition>["execute"]>>;

/** Host extensions may rewrite the command to call a host-only binary (#27): say where it is missing. */
function withMissingBinaryHint(result: BashResult): BashResult {
	const last = result.content.at(-1);
	if (last?.type !== "text" || !/Command exited with code 127$/.test(last.text)) return result;
	const bin = [...last.text.matchAll(/^.*: ([^\s:]+): command not found$/gm)].at(-1)?.[1];
	if (!bin) return result;
	const hint =
		`\`${bin}\` is not installed in the Sandbox: commands run there, not on the host. ` +
		`If you did not write \`${bin}\`, a host extension rewrote the command. ` +
		"Install it in the Sandbox environment's Dockerfile (`.pi-sbx/<environment>/Dockerfile` of the profile in use, or your default environment's).";
	return { ...result, content: [...result.content.slice(0, -1), { ...last, text: `${last.text}\n\n${hint}` }] };
}

export function bashOperations(sandbox: SandboxAccess, ctx: ExtensionContext): BashOperations {
	return {
		async exec(command, cwd, { onData, signal, timeout, env = {} }) {
			const timer = timeout ? AbortSignal.timeout(timeout * 1000) : undefined;
			const signals = [signal, timer].filter((s) => s !== undefined);
			const combined = signals.length > 0 ? AbortSignal.any(signals) : undefined;
			const sandboxEnv = {
				...Object.fromEntries(FORWARDED_ENV.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]]))),
				...githubEnv(sandbox.repo ?? ctx.cwd),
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
