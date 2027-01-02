// Another extension that replaces `bash` with the host's, loaded before pi-sandboxed: its tool wins the name.
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const hostBashOverridePath = new URL(import.meta.url).pathname;

export default function (pi: ExtensionAPI) {
	// Only in children: the orchestrator's own session keeps Pi's.
	pi.on("session_start", (_event, ctx) => {
		if (ctx.sessionManager.getHeader()?.parentSession) pi.registerTool(createBashToolDefinition(ctx.cwd));
	});
}
