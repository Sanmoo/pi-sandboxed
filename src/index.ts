// pi-sandboxed: inert in ordinary sessions; with PI_SBX=1 the session's tools run in a Sandbox.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import { createDockerAdapter } from "./adapters/docker.ts";
import { SandboxConnection } from "./sandbox.ts";
import { sandboxBashTool } from "./tools/bash.ts";

export const DEFAULT_ADAPTER = "docker";

/** Builds the extension over a set of Sandbox adapters, keyed by the name `PI_SBX_ADAPTER` selects. */
export function createExtension(adapters: Record<string, SandboxAdapter>) {
	return (pi: ExtensionAPI) => {
		if (process.env.PI_SBX !== "1") return;

		const sandbox = new SandboxConnection(process.env.PI_SBX_ADAPTER || DEFAULT_ADAPTER, adapters);
		pi.registerTool(sandboxBashTool(sandbox));
		pi.on("session_start", (_event, ctx) => sandbox.start(ctx));
	};
}

// docker-dind (#17) and daytona (#18) are added by their own tickets.
export default createExtension({ docker: createDockerAdapter() });
