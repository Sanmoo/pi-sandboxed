// Loaded before pi-sandboxed: a child's Sandbox is already unknown when its session starts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const forgetSandboxesPath = new URL(import.meta.url).pathname;

export const forgetSandboxes = () => ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:subagent-sandboxes")] as Map<string, unknown> | undefined)?.clear();

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.sessionManager.getHeader()?.parentSession) forgetSandboxes();
	});
}
