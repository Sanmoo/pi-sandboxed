// `sandbox_subagent` (ADR-0016): in an ordinary session with `subagentSandboxes` on, launches a pi-subagents agent
// that works in a Sandbox of its own, opened from a branch of a host repository. The agent's model loop stays in this
// process; pi-subagents asks this provider for its directory (an anchor) when it starts, which is when the Sandbox opens.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkspacePrepareContext } from "@gotgenes/pi-subagents";
import type { SandboxAdapter } from "./adapter.ts";
import { OUTBOX, outboxDir } from "./agent-files.ts";
import { isAnchored, removeDeadLeftovers } from "./anchor.ts";
import { registerRootUi } from "./approval.ts";
import { readConfig } from "./config.ts";
import { readEntries, type RegistryEntry } from "./registry.ts";
import { parentSessionId } from "./sandbox.ts";
import { interruption, SandboxedAgent, sandboxKey, type SubagentsService } from "./sandboxed-agent.ts";
import { confirmedChildren } from "./sandboxed-child.ts";
import { dropPack, goneError, type Launch, parameters, prepareContinue, prepareRequest } from "./sandboxed-launch.ts";
import { errorMessage, setupLog } from "./setup.ts";

const TOOL = "sandbox_subagent";

export function registerSandboxedSubagents(pi: ExtensionAPI, adapters: Record<string, SandboxAdapter>) {
	/** Every launch of this session, by agent id. */
	const agents = new Map<string, SandboxedAgent>();
	let service: SubagentsService | undefined;
	let providing = false;
	let closed = false;
	let sessionId: string | undefined;
	// A terminal that goes away takes Pi with it in 5 s, and `session_shutdown` does not say so: the signal does.
	// Listening also keeps a hang-up from killing a Pi that is quitting, which no longer listens for it itself.
	const hangup = new AbortController();
	const onHangup = () => hangup.abort(new Error("the terminal is gone"));

	/** Registered once and never removed: without it, a queued agent would run on the host. */
	const provide = (subagents: SubagentsService) => {
		if (providing) return;
		subagents.registerWorkspaceProvider({
			async prepare({ agentId }: WorkspacePrepareContext) {
				// `spawn` asks before it returns the id: the launch is recorded once it does.
				await null;
				// An agent of `subagent`: it runs as it does today.
				return agents.get(agentId)?.open();
			},
		});
		providing = true;
	};

	const holder = (sandbox: string) => [...agents.values()].find((a) => a.sandbox === sandbox && a.busy);
	const inUse = (agent: SandboxedAgent) => new Error(`its Sandbox is in use by agent "${agent.description}" (${agent.id}) of this session`);

	/** The registry entry `continue: id` names, once no agent of this session still has its Sandbox. */
	const keptEntry = async (id: string): Promise<RegistryEntry> => {
		const own = agents.get(id);
		const find = (sandbox?: string) =>
			readEntries().find((e) => e.agent && (e.agent.ids.includes(id) || sandboxKey(e.adapter, e.sandboxId) === sandbox));
		const recorded = find(own?.sandbox);
		const sandbox = recorded ? sandboxKey(recorded.adapter, recorded.sandboxId) : own?.sandbox;
		for (const agent of agents.values()) {
			if (agent !== own && (sandbox === undefined || agent.sandbox !== sandbox)) continue;
			if (agent.busy) throw inUse(agent);
			// An end still under way: the result that offers `continue` comes before it is over.
			await agent.released();
		}
		// Read again: the end just waited for writes it, or removes it.
		const entry = find(sandbox);
		if (entry) return entry;
		if (own?.sandbox) throw goneError(own.repo, own.prefix, own.sandboxName);
		throw new Error(`unknown id ${id}: no Sandbox of a Sandboxed subagent is recorded for it`);
	};

	registerRootUi(pi);
	pi.on("session_start", (_event, ctx) => {
		if (parentSessionId(ctx) !== undefined || isAnchored(ctx.cwd)) return;
		try {
			const enabled: unknown = readConfig().subagentSandboxes;
			if (enabled !== undefined && typeof enabled !== "boolean") {
				throw new Error(`pi-sbx config: "subagentSandboxes" must be true or false, got ${JSON.stringify(enabled)}`);
			}
			if (!enabled) return;
		} catch (error) {
			setupLog(ctx)(`${errorMessage(error)}; ${TOOL} is not available`, "error");
			return;
		}
		sessionId = ctx.sessionManager.getSessionId();
		// Captured now: every child publishes its own under the same symbol, and removes it when it ends.
		service = (globalThis as Record<symbol, unknown>)[Symbol.for("@gotgenes/pi-subagents:service")] as SubagentsService | undefined;
		pi.registerTool({
			name: TOOL,
			label: "Sandbox subagent",
			description:
				"Launches a subagent that works in a Sandbox of its own, on a branch of a git repository of the user's machine. " +
				"With `continue`, the agent takes over a kept Sandbox instead, uncommitted work included. " +
				"It runs in the background and gets only committed code, plus the `files` you name. What it leaves in /outbox reaches the user's machine. Its commits come back to that repository under " +
				"refs/sbx/<agent id>/<branch>; no branch of the user's moves. get_subagent_result and steer_subagent work as for other subagents.",
			promptSnippet: "Launch a subagent that works in a Sandbox of its own, on a branch of a local repository",
			parameters,
			async execute(_toolCallId, params, signal, _onUpdate, toolCtx) {
				if (!service) throw new Error(`${TOOL} needs @gotgenes/pi-subagents, which is not loaded in this session`);
				// A child loads only what the user's own settings install: anything else would leave its tools on the host.
				if (pi.getAllTools().find((t) => t.name === TOOL)?.sourceInfo.scope !== "user") {
					throw new Error(`${TOOL} needs pi-sandboxed installed in your user settings (\`pi install\`), not only for a project or with \`pi -e\`: a subagent would not load it`);
				}
				try {
					provide(service);
				} catch (error) {
					throw new Error(`${TOOL} cannot give its agents a Sandbox: ${errorMessage(error)}`);
				}
				removeDeadLeftovers();
				if (!process.listeners("SIGHUP").includes(onHangup)) process.on("SIGHUP", onHangup);
				let request: Launch;
				if (params.continue === undefined) request = await prepareRequest(toolCtx, params, adapters);
				else {
					const field = (["repo", "branch", "from", "refs", "profile"] as const).find((name) => params[name] !== undefined);
					if (field) throw new Error(`"${field}" cannot be given with "continue": the Sandbox keeps the one it was opened with`);
					request = await prepareContinue(toolCtx, params, adapters, await keptEntry(params.continue));
				}
				let id: string;
				try {
					if (closed || signal?.aborted) throw new Error("the launch was aborted; nothing was launched");
					// Another `continue` may have taken it while this one was checked; no await from here to `agents.set`.
					const other = request.kept && holder(sandboxKey(request.profile.adapterName, request.kept.sandboxId));
					if (other) throw inUse(other);
					id = service.spawn(params.subagent_type ?? "general-purpose", params.prompt, {
						description: params.description,
						model: params.model,
						thinkingLevel: params.thinking,
						foreground: false,
					});
				} catch (error) {
					dropPack(request);
					throw error;
				}
				// No await since `spawn`: the provider looks the id up after yielding.
				const agent = new SandboxedAgent(id, request, service, toolCtx, hangup.signal);
				agents.set(id, agent);
				const result =
					"Sandboxed subagent launched in the background.\n" +
					`Agent ID: ${id}\n` +
					`Its commits arrive in ${request.repo} as refs/sbx/${agent.prefix}/${request.branch}, after each of its turns; no branch moves.\n` +
					`Files it leaves in ${OUTBOX} arrive in ${outboxDir(agent.prefix)}.`;
				return { content: [{ type: "text" as const, text: result }], details: undefined };
			},
		});
	});

	// A child without this extension (excluded from children, say) has the host's tools: stop it before its first turn.
	pi.events.on("subagents:child:bound", (data) => {
		const child = data as { sessionId: string; parentSessionId?: string };
		if (child.parentSessionId !== sessionId || confirmedChildren.has(child.sessionId)) return;
		for (const agent of agents.values()) {
			if (agent.connection && !agent.confirmed) {
				agent.fail("its session did not load pi-sandboxed, so its tools would run on the host; install pi-sandboxed so that subagents load it");
			}
		}
	});
	// An agent stopped after asking a question, or while a resume waited, keeps its workspace: pi-subagents does not dispose it.
	const ended = (data: unknown) => {
		const { id } = data as { id: string };
		const agent = agents.get(id);
		const status = service?.getRecord(id)?.status;
		if (status !== "stopped" && status !== "error") return;
		// One stopped in the queue has no other notice.
		agent?.dropFiles();
		if (agent?.connection) void agent.end(interruption(status, status));
	};
	pi.events.on("subagents:failed", ended);
	pi.events.on("subagents:resumed", ended);

	// Stopping a running agent while closing notifies the orchestrator, which would start a turn: its tools must not run.
	pi.on("turn_start", (_event, ctx) => {
		if (closed && agents.size) ctx.abort();
	});

	// Whichever extension Pi tells first, this waits for every Sandbox to be stopped, or destroyed if still opening.
	pi.on("session_shutdown", async () => {
		closed = true;
		// Queued ones first: stopping a running one frees its slot.
		for (const agent of agents.values()) if (service?.getRecord(agent.id)?.status === "queued") service.abort(agent.id);
		await Promise.all([...agents.values()].map((agent) => agent.close()));
		process.off("SIGHUP", onHangup);
	});
}
