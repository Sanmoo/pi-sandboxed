// pi-sandboxed: with PI_SBX=1 the session's tools run in a Sandbox; an ordinary session is untouched unless the user
// turns `subagentSandboxes` on, which gives it `sandbox_subagent` (ADR-0016).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import { createDaytonaAdapter } from "./adapters/daytona.ts";
import { createDockerAdapter, createDockerDindAdapter } from "./adapters/docker.ts";
import { createLambdaMicrovmAdapter } from "./adapters/lambda-microvm.ts";
import { createLizardAdapter } from "./adapters/lizard.ts";
import { applyActiveTools } from "./active-tools.ts";
import { refuseOutsideSandboxMode } from "./refuse.ts";
import { CONTEXT_SECTION, contextBlock } from "./context.ts";
import { SandboxConnection, UNRESOLVED_ADAPTER, WORKSPACE } from "./sandbox.ts";
import { mirrorPromptedPaths } from "./mirror.ts";
import { syncCommits } from "./sync.ts";
import { bashOperations, sandboxBashTool } from "./tools/bash.ts";
import { sandboxEditTool, sandboxFindTool, sandboxLsTool, sandboxReadTool, sandboxWriteTool } from "./tools/files.ts";
import { sandboxGrepTool } from "./tools/grep.ts";
import { registerTransfer } from "./transfer.ts";
import { registerRootUi } from "./approval.ts";
import { registerHostBash } from "./host-bash.ts";
import { guardToolCalls } from "./host-namespaces.ts";
import { registerSandboxedChild } from "./sandboxed-child.ts";
import { registerSandboxedSubagents } from "./sandboxed-subagents.ts";

/** Builds the extension over a set of Sandbox adapters, keyed by name (`--adapter`, a profile's `adapter`). */
export function createExtension(adapters: Record<string, SandboxAdapter>) {
	return (pi: ExtensionAPI) => {
		if (process.env.PI_SBX !== "1") {
			refuseOutsideSandboxMode(pi);
			registerSandboxedChild(pi);
			registerSandboxedSubagents(pi, adapters);
			return;
		}

		// What the user typed on pi-sbx; the root session resolves its Sandbox profile from it.
		const request = {
			profile: process.env.PI_SBX_PROFILE || undefined,
			adapter: process.env.PI_SBX_ADAPTER || undefined,
			recreate: process.env.PI_SBX_RECREATE === "1",
		};
		const sandbox = new SandboxConnection(
			request,
			adapters,
			(type, data) => pi.appendEntry(type, data),
			(content) => pi.sendMessage({ customType: "pi-sbx", content, display: true }),
		);
		pi.registerTool(sandboxBashTool(sandbox));
		pi.registerTool(sandboxReadTool(sandbox));
		pi.registerTool(sandboxWriteTool(sandbox));
		pi.registerTool(sandboxEditTool(sandbox));
		pi.registerTool(sandboxLsTool(sandbox));
		pi.registerTool(sandboxFindTool(sandbox));
		pi.registerTool(sandboxGrepTool(sandbox));
		registerRootUi(pi);
		registerTransfer(pi, sandbox);
		registerHostBash(pi);
		guardToolCalls(pi);
		pi.on("session_start", (_event, ctx) => {
			applyActiveTools(pi, ctx);
			return sandbox.start(ctx);
		});
		// A root whose Sandbox setup failed is shutting down; in print mode (no shutdown) its prompts must not run.
		pi.on("input", () => {
			if (sandbox.setupFailed) return { action: "handled" as const };
			// Resumes an idle-stopped Sandbox while the model writes its first response.
			sandbox.touch();
		});
		// Idle stop's clock: a run in progress is activity until it settles, except while it waits on a dialog.
		pi.on("agent_start", () => sandbox.setRunning(true));
		pi.on("agent_settled", () => sandbox.setRunning(false));
		pi.on("ui_prompt_start", () => sandbox.setWaiting(true));
		pi.on("ui_prompt_end", () => sandbox.setWaiting(false));
		// Tools registered later (e.g. MCP tools after connecting) are active on registration: re-apply every run.
		pi.on("before_agent_start", (_event, ctx) => applyActiveTools(pi, ctx));
		pi.on("before_agent_start", () => {
			const notice = sandbox.takeNotice();
			return notice ? { message: { customType: "pi-sbx", content: notice, display: true } } : undefined;
		});
		// Skills and Pi's docs are listed by host path: copy them into the Sandbox before the agent's first tool call.
		pi.on("before_agent_start", (event, ctx) =>
			mirrorPromptedPaths(sandbox, ctx, event.systemPrompt, event.systemPromptOptions.skills ?? []),
		);
		// A turn that reached no idle-stopped Sandbox (e.g. another extension's tool-free turn) has nothing to sync and must not resume it.
		pi.on("turn_end", async (_event, ctx) => {
			if (sandbox.ownsSandbox && !sandbox.idleStopped) await syncCommits(sandbox, ctx, { repo: ctx.cwd, prefix: ctx.sessionManager.getSessionId() });
		});
		pi.on("session_shutdown", (_event, ctx) => sandbox.stop(ctx));
		// A prompt section rather than a replaced systemPrompt: Pi still renders the tool list after handlers run.
		pi.on("before_agent_start", (event) => {
			event.systemPromptOptions.sections[CONTEXT_SECTION] = contextBlock(sandbox.adapterName ?? UNRESOLVED_ADAPTER, sandbox.optionalClis ?? []);
		});
		// The user's `!cmd` runs in the Sandbox's workspace, never on the host.
		pi.on("user_bash", (_event, ctx) => {
			sandbox.touch();
			const operations = bashOperations(sandbox, ctx);
			return { operations: { exec: (command, _hostCwd, options) => operations.exec(command, WORKSPACE, options) } };
		});
	};
}

export default createExtension({
	docker: createDockerAdapter(),
	"docker-dind": createDockerDindAdapter(),
	daytona: createDaytonaAdapter(),
	"lambda-microvm": createLambdaMicrovmAdapter(),
	lizard: createLizardAdapter(),
});
