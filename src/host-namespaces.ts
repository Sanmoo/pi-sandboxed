// Which tool calls a sandbox-mode session runs (#127, ADR-0015): the allowed tools (active-tools.ts), and the tools of
// the namespaces the user lists in their own config (`hostNamespaces`), whose writes ask the user unless set not to.
// Every other call is refused, so codemode scripts cannot reach `codemode`/`deferred` tools (e.g. host MCP servers).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { allowedTools } from "./active-tools.ts";
import { approvalUi, requester, serialized } from "./approval.ts";
import { readConfig } from "./config.ts";

const APPROVE = "Approve";
const DECLINE = "Decline";

/** JSON escapes C0 controls; this escapes what it leaves (DEL, C1, bidi controls) so nothing hides in the dialog. */
const showArgs = (input: unknown) =>
	JSON.stringify(input, null, 2).replace(/[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function guardToolCalls(pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (allowedTools(pi).has(event.toolName)) return undefined;
		const tool = pi.getAllTools().find((t) => t.name === event.toolName);
		let listed;
		try {
			listed = tool?.namespace && readConfig().hostNamespaces?.[tool.namespace.name];
		} catch (error) {
			return { block: true, reason: `pi-sbx could not read your config, so ${event.toolName} did not run: ${(error as Error).message}` };
		}
		if (!tool || !listed) {
			return {
				block: true,
				reason: `${event.toolName} is not reachable in a Sandbox session: only the Sandbox's tools and the namespaces the user lists in "hostNamespaces" of their pi-sbx config are.`,
			};
		}
		if (tool.annotations?.readOnlyHint === true || listed.writeApproval === "never") return undefined;
		const ui = approvalUi(ctx);
		if (!ui) return { block: true, reason: `No user can approve ${event.toolName} (the user's session has no UI), so it did not run.` };
		const choice = await serialized(ui, () =>
			ui.select(
				`${requester(ctx)} asks to run ${event.toolName}, a tool of "${tool.namespace!.name}" that may write outside the Sandbox.\nArguments (escaped):\n${showArgs(event.input)}`,
				[APPROVE, DECLINE],
				{ signal: ctx.signal },
			),
		);
		return choice === APPROVE && !ctx.signal?.aborted ? undefined : { block: true, reason: `The user declined ${event.toolName}; it did not run.` };
	});
}
