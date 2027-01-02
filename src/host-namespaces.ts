// Which tool calls a sandbox-mode session runs (#127, ADR-0015): the allowed tools (active-tools.ts), and the tools of
// the namespaces the user lists in their own config (`hostNamespaces`), whose writes ask the user unless set not to.
// Every other call is refused, so codemode scripts cannot reach `codemode`/`deferred` tools (e.g. host MCP servers).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { allowedTools } from "./active-tools.ts";
import { APPROVE, approvalUi, DECLINE, escapeHidden, requester, serialized } from "./approval.ts";
import { type HostNamespaceConfig, readConfig } from "./config.ts";

/** JSON escapes C0 controls and backslashes; `escapeHidden` escapes what it leaves, so nothing hides in the dialog. */
const showArgs = (input: unknown) => escapeHidden(JSON.stringify(input, null, 2));

export function guardToolCalls(pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		const all = pi.getAllTools();
		if (allowedTools(all).has(event.toolName)) return undefined;
		const tool = all.find((t) => t.name === event.toolName);
		let namespaceConfig: HostNamespaceConfig | undefined;
		try {
			const listed = tool?.namespace && readConfig().hostNamespaces;
			// Own keys only: a namespace named "constructor" must not find Object.prototype's.
			if (listed && Object.hasOwn(listed, tool.namespace!.name)) namespaceConfig = listed[tool.namespace!.name];
		} catch (error) {
			return { block: true, reason: `pi-sbx could not read your config, so ${event.toolName} did not run: ${(error as Error).message}` };
		}
		if (!tool || !namespaceConfig) {
			return {
				block: true,
				reason: `${event.toolName} is not reachable in a Sandbox session: only the Sandbox's tools and the namespaces the user lists in "hostNamespaces" of their pi-sbx config are.`,
			};
		}
		const { writeApproval } = namespaceConfig;
		if (tool.annotations?.readOnlyHint === true || writeApproval === "never") return undefined;
		const ui = approvalUi(ctx);
		if (!ui) return { block: true, reason: `No user can approve ${event.toolName} (the user's session has no UI), so it did not run.` };
		if (writeApproval !== undefined && writeApproval !== "ask") {
			ui.notify(
				`your pi-sbx config sets "hostNamespaces.${tool.namespace!.name}.writeApproval" to ${JSON.stringify(writeApproval)}, which is not "ask" or "never": asking`,
				"warning",
			);
		}
		const choice = await serialized(ui, async () => {
			if (ctx.signal?.aborted) return undefined;
			return ui.select(
				`${requester(ctx)} asks to run ${event.toolName}, a tool of "${tool.namespace!.name}" that may write outside the Sandbox.\nArguments (escaped):\n${showArgs(event.input)}`,
				[APPROVE, DECLINE],
				{ signal: ctx.signal },
			);
		}, ctx);
		return choice === APPROVE && !ctx.signal?.aborted ? undefined : { block: true, reason: `The user declined ${event.toolName}; it did not run.` };
	});
}
