// The session of a Sandboxed subagent (ADR-0016), which is any session whose directory is an anchor: at its start the
// file and shell tools become the Sandbox's. It never opens or stops a Sandbox (the Orchestrator session does), and
// fails closed: each operation looks the Sandbox up by the anchor, and without one nothing runs, on the host or
// anywhere else.
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { applyActiveTools, REMOTE_BUILTINS } from "./active-tools.ts";
import { OUTBOX } from "./agent-files.ts";
import { isAnchored } from "./anchor.ts";
import { dialogWaits } from "./approval.ts";
import { CONTEXT_SECTION, contextBlock } from "./context.ts";
import { registerHostBash } from "./host-bash.ts";
import { guardToolCalls } from "./host-namespaces.ts";
import { mirrorPromptedPaths } from "./mirror.ts";
import { parentSessionId, SandboxConnection, UNRESOLVED_ADAPTER, WORKSPACE } from "./sandbox.ts";
import { bashOperations, sandboxBashTool } from "./tools/bash.ts";
import { sandboxEditTool, sandboxFindTool, sandboxLsTool, sandboxReadTool, sandboxWriteTool } from "./tools/files.ts";
import { sandboxGrepTool } from "./tools/grep.ts";
import { registerTransfer } from "./transfer.ts";

/** A Sandboxed subagent as its own session sees it. */
export interface AgentLink {
	/** The agent's id, also the prefix of its refs. */
	readonly id: string;
	/** The launch's repository on the host. */
	readonly repo: string;
	/** The orchestrator's directory. */
	readonly hostCwd: string;
	readonly branch: string;
	/** It takes over a Sandbox another agent started (`continue`). */
	readonly continued: boolean;
	/** The other branches it received. */
	readonly refs: string[];
	/** The host files it received, at the same absolute paths. */
	readonly files: string[];
	readonly adapterName: string;
	/** What is logged with it reaches the orchestrator's UI. */
	readonly ctx: ExtensionContext;
	/** The orchestrator's hold on the Sandbox: absent until it opens and once it ends. */
	readonly connection?: SandboxConnection;
	/** The agent's session has this extension; `tell` gives that session a message. */
	confirm(tell: (message: string) => void): void;
	/** The agent's first run started. */
	started(): void;
	/** Stops the agent for `cause`. */
	fail(cause: string): void;
	/** Brings the turn's commits to the host. */
	syncTurn(): Promise<void>;
}

// Shared between the module instances of the orchestrator and its children through `globalThis`.
const shared = <T>(name: string, create: () => T): T => ((globalThis as Record<symbol, unknown>)[Symbol.for(name)] ??= create()) as T;

/** Sandboxed subagents of this process, by anchor. */
export const agentLinks = shared("pi-sandboxed:subagent-sandboxes", () => new Map<string, AgentLink>());
/** Child sessions that loaded this extension and finished setting up their tools. */
export const confirmedChildren = shared("pi-sandboxed:confirmed-children", () => new Set<string>());

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function registerSandboxedChild(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		// A reopened child session may run elsewhere than the anchor it records.
		const anchor = [ctx.cwd, ctx.sessionManager.getHeader()?.cwd].find((cwd) => cwd !== undefined && isAnchored(cwd));
		if (anchor !== undefined) {
			try {
				setUp(pi, ctx, anchor);
			} catch (error) {
				// The guard is registered first, so no host tool runs whatever failed after it.
				agentLinks.get(anchor)?.fail(`could not set up the agent's tools: ${text(error)}`);
			}
		}
		if (parentSessionId(ctx) !== undefined) confirmedChildren.add(ctx.sessionManager.getSessionId());
	});
}

function setUp(pi: ExtensionAPI, ctx: ExtensionContext, anchor: string) {
	const link = () => agentLinks.get(anchor);
	const agent = link();
	// The Sandbox's tools, marked to tell them from another extension's of the same name, which would run on the host.
	const marks = new Map<string, string[]>();
	const isOurs = (name: string) => {
		const tool = pi.getAllTools().find((t) => t.name === name);
		return tool !== undefined && tool.promptGuidelines === marks.get(name);
	};
	const overridden = (name: string) =>
		`another extension's \`${name}\` replaces the Sandbox's in this Sandboxed subagent, so it would run on the host.`;
	const replaced = () => REMOTE_BUILTINS.find((name) => pi.getAllTools().some((t) => t.name === name) && !isOurs(name));
	// Every call is refused then, not only the replaced tool's: the other tools allowed are told by \`bash\`'s source.
	pi.on("tool_call", () => {
		const name = replaced();
		if (!name) return undefined;
		link()?.fail(overridden(name));
		return { block: true, reason: `${overridden(name)} Nothing was run.` };
	});
	// pi-tasks' launcher, allowed in sandbox mode: an agent launched from here would have the host's tools.
	pi.on("tool_call", (event) =>
		event.toolName === "TaskExecute" ? { block: true, reason: "A Sandboxed subagent launches no other agent: it would run on the user's machine." } : undefined,
	);
	guardToolCalls(pi);

	const sandbox = new SandboxConnection({}, {});
	sandbox.follow(() => link()?.connection?.handle, agent?.repo, agent?.adapterName);

	const register = (tool: ToolDefinition<any, any, any>) => {
		const promptGuidelines = [...(tool.promptGuidelines ?? [])];
		marks.set(tool.name, promptGuidelines);
		pi.registerTool({ ...tool, promptGuidelines });
	};
	for (const create of [sandboxBashTool, sandboxReadTool, sandboxWriteTool, sandboxEditTool, sandboxLsTool, sandboxFindTool, sandboxGrepTool]) {
		register(create(sandbox) as ToolDefinition<any, any, any>);
	}
	// Host paths of these tools are the user's, not relative to the anchor.
	const onHost: ExtensionAPI = Object.create(pi, {
		registerTool: {
			value: (tool: ToolDefinition<any, any, any>) =>
				pi.registerTool({
					...tool,
					execute: (id, params, signal, onUpdate, toolCtx) =>
						tool.execute(id, params, signal, onUpdate, Object.create(toolCtx, { cwd: { value: link()?.hostCwd ?? toolCtx.cwd } })),
				}),
		},
	});
	registerTransfer(onHost, sandbox);
	registerHostBash(onHost);

	pi.on("before_agent_start", (_event, runCtx) => applyActiveTools(pi, runCtx));
	pi.on("before_agent_start", () => {
		const notice = link()?.connection?.takeNotice();
		return notice ? { message: { customType: "pi-sbx", content: notice, display: true } } : undefined;
	});
	pi.on("before_agent_start", async (event) => {
		const current = link();
		if (current) await mirrorPromptedPaths(sandbox, current.ctx, event.systemPrompt, event.systemPromptOptions.skills ?? []);
	});
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections[CONTEXT_SECTION] = contextBlock(
			sandbox.adapterName ?? UNRESOLVED_ADAPTER,
			sandbox.optionalClis ?? [],
			agentContext(link()),
		);
	});
	pi.on("agent_start", () => {
		link()?.started();
		sandbox.setRunning(true);
	});
	pi.on("agent_settled", () => sandbox.setRunning(false));
	// Its approvals are asked in the orchestrator's UI: like a root's, they pause its Idle stop.
	const session = ctx.sessionManager.getSessionId();
	let dialogs = 0;
	dialogWaits.set(session, (waiting) => sandbox.setWaiting((dialogs += waiting ? 1 : -1) > 0));
	pi.on("session_shutdown", () => void dialogWaits.delete(session));
	pi.on("turn_end", () => link()?.syncTurn());
	pi.on("user_bash", (_event, bashCtx) => {
		const operations = bashOperations(sandbox, bashCtx);
		return { operations: { exec: (command, _hostCwd, options) => operations.exec(command, WORKSPACE, options) } };
	});

	applyActiveTools(pi, ctx);
	agent?.confirm((message) => pi.sendMessage({ customType: "pi-sbx", content: message, display: true }));
	const name = replaced();
	if (name) agent?.fail(overridden(name));
}

/** What the context block adds for a Sandboxed subagent. */
function agentContext(agent: AgentLink | undefined): string[] {
	if (!agent) return [];
	return [
		agent.continued
			? `You are taking over work another agent started, on branch ${agent.branch} in ${WORKSPACE}, yours alone now: look at \`git status\` before anything else.`
			: `You work on branch ${agent.branch}, already checked out in ${WORKSPACE} and yours alone: you need no git worktree of your own.`,
		agent.refs.length ? `Other branches you received, as local branches: ${agent.refs.join(", ")}.` : "",
		"The working directory your prompt shows is on the user's machine: it does not exist in the Sandbox and says nothing about whether there is a git repository.",
		"`~` in the Sandbox is a different folder from the user's: a path written with `~` does not name a file of theirs.",
		agent.files.length ? `Files of the user's you received, at the same absolute paths: ${agent.files.join(", ")}.` : "",
		`Leave the files you deliver, other than commits, in ${OUTBOX}: after each of your turns, what is there is copied to the user's machine.`,
	].filter(Boolean);
}
