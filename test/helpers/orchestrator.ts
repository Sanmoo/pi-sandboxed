// An Orchestrator session (Seam 1 without PI_SBX) with the real pi-subagents, whose scripted model also plays every child.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { readEntries } from "../../src/registry.ts";
import { git } from "./git-repo.ts";
import { installDouble, installedDoublePath } from "./installed-double.ts";
import { type Seam1, type Seam1Options, startSeam1 } from "./seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "./temp-dir-adapter.ts";
import { tempDir } from "./temp.ts";

export const subagentsPath = fileURLToPath(new URL("../../node_modules/@gotgenes/pi-subagents", import.meta.url));

export type ToolResult = { text: string; isError: boolean };
type Call = { name: string; args: Record<string, unknown> };
/** One child tool call, a bash command, several calls in one response, or a model response that fails. */
type Step = string | Call | Call[] | { error: string };

export interface OrchestratorOptions extends Partial<Pick<Seam1Options, "files" | "ui">> {
	/** The pi-sbx user config; `adapter` defaults to the double. */
	config?: Record<string, unknown>;
	adapter?: TempDirAdapter;
	/** The installed extensions, in load order. */
	installed?: string[];
	env?: Record<string, string | undefined>;
	/** Inline extensions, which do not reach subagent children. */
	extensions?: Seam1Options["extensions"];
}

export interface SubagentsRecord {
	id: string;
	status: string;
	description: string;
	result?: string;
	error?: string;
}

export interface SubagentsHandle {
	getRecord(id: string): SubagentsRecord | undefined;
	listAgents(): SubagentsRecord[];
	abort(id: string): boolean;
	registerWorkspaceProvider(provider: { prepare(): Promise<undefined> }): () => void;
}

export const textOf = (content: string | { type: string; text?: string }[]) =>
	typeof content === "string" ? content : content.map((c) => c.text ?? "").join("");

export async function orchestrate(options: OrchestratorOptions = {}) {
	const adapter = options.adapter ?? createTempDirAdapter();
	installDouble(adapter);
	const configDir = tempDir("config");
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ adapter: adapter.name, subagentSandboxes: true, ...options.config }));
	const cache = tempDir("cache");
	const h = await startSeam1({
		extensions: options.extensions ?? [],
		installed: options.installed ?? [installedDoublePath, subagentsPath],
		files: options.files,
		ui: options.ui,
		env: { PI_SBX: undefined, PI_SBX_ADAPTER: undefined, PI_SBX_PROFILE: undefined, PI_SBX_CONFIG_DIR: configDir, XDG_CACHE_HOME: cache, ...options.env },
	});
	// Captured now: every child publishes its own under the same symbol.
	const service = (globalThis as Record<symbol, unknown>)[Symbol.for("@gotgenes/pi-subagents:service")] as SubagentsHandle;

	/** Per child task: what each of its calls does, and what came back. */
	const children = new Map<string, Step[]>();
	const results = new Map<string, ToolResult[]>();
	const prompts = new Map<string, string>();
	let pending: Call[] | undefined;
	let answered: ToolResult[] | undefined;

	const toCall = (step: string | Call): Call => (typeof step === "string" ? { name: "bash", args: { command: step } } : step);
	const step: FauxResponseStep = (context) => {
		const first = context.messages.find((m) => m.role === "user");
		const name = /task:([\w-]+)/.exec(first ? textOf(first.content) : "")?.[1];
		const toolResults = context.messages.filter((m) => m.role === "toolResult");
		if (name === undefined) {
			if (pending) {
				const calls = pending;
				pending = undefined;
				return fauxAssistantMessage(calls.map((c) => fauxToolCall(c.name, c.args as never)), { stopReason: "toolUse" });
			}
			const last = context.messages.findLastIndex((m) => m.role === "assistant");
			const fresh = context.messages.slice(last + 1).filter((m) => m.role === "toolResult");
			if (fresh.length) answered = fresh.map((r) => ({ text: textOf(r.content), isError: r.isError }));
			return fauxAssistantMessage(fauxText("ok"));
		}
		// The system prompt reaches the model as system messages: base content plus named sections.
		prompts.set(
			name,
			context.messages
				.flatMap((m) => (m.role === "system" ? [typeof m.content === "string" ? m.content : textOf(m.content), ...Object.values(m.sections ?? {})] : []))
				.join("\n"),
		);
		results.set(
			name,
			toolResults.map((r) => ({ text: textOf(r.content), isError: r.isError })),
		);
		// One step per response that called tools.
		const done = context.messages.filter((m) => m.role === "assistant" && m.content.some((c) => c.type === "toolCall")).length;
		const next = children.get(name)?.[done];
		if (next === undefined) return fauxAssistantMessage(fauxText(`${name} done`));
		if (typeof next !== "string" && "error" in next) return fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: next.error });
		const calls = (Array.isArray(next) ? next : [next]).map(toCall);
		return fauxAssistantMessage(calls.map((c) => fauxToolCall(c.name, c.args as never)), { stopReason: "toolUse" });
	};
	h.faux.setResponses(Array(500).fill(step));

	/** The orchestrator calls these tools in one message; resolves with their results. */
	async function calls(...toolCalls: Call[]): Promise<ToolResult[]> {
		await h.session.agent.waitForIdle();
		pending = toolCalls;
		answered = undefined;
		await h.session.prompt("go");
		const got = answered as ToolResult[] | undefined;
		if (!got) throw new Error(`no results for ${toolCalls.map((c) => c.name).join(", ")}`);
		return got;
	}

	const call = async (name: string, args: Record<string, unknown>) => (await calls({ name, args }))[0]!;

	/** The launch call of a child whose prompt is `task:<name>`, running `steps`. */
	function sandboxed(name: string, steps: Step[], args: Record<string, unknown>): Call {
		children.set(name, steps);
		return { name: "sandbox_subagent", args: { prompt: `task:${name}`, description: `agent ${name}`, ...args } };
	}

	function local(name: string, steps: Step[], args: Record<string, unknown> = {}): Call {
		children.set(name, steps);
		return { name: "subagent", args: { prompt: `task:${name}`, description: `agent ${name}`, subagent_type: "general-purpose", ...args } };
	}

	const idOf = (result: ToolResult) => {
		const id = /Agent ID: (\S+)/.exec(result.text)?.[1];
		if (!id) throw new Error(`no agent id in: ${result.text}`);
		return id;
	};

	/** The agents' outcomes, as `get_subagent_result` reports them once each ends. */
	const wait = (...ids: string[]) => calls(...ids.map((id) => ({ name: "get_subagent_result", args: { agent_id: id, wait: true } })));

	return {
		...h,
		adapter,
		cache,
		configDir,
		service,
		results,
		prompts,
		children,
		calls,
		call,
		sandboxed,
		local,
		idOf,
		wait,
		/** Closes the orchestrator as quitting Pi does, resolving once every extension is done. */
		close: () => h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
		/** Resolves once `ready` holds. */
		async until(ready: () => boolean | Promise<boolean>, what = "condition") {
			const deadline = Date.now() + 15_000;
			while (!(await ready())) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		},
		/** The state of each Sandbox left. */
		states: async () => (await adapter.list()).map((s) => s.state),
		anchors() {
			const dir = join(cache, "pi-sbx", "anchors");
			return existsSync(dir) ? readdirSync(dir) : [];
		},
		async dispose() {
			await h.dispose();
		},
	};
}

export type Orchestrator = Awaited<ReturnType<typeof orchestrate>>;

export async function withOrchestrator(options: OrchestratorOptions, body: (o: Orchestrator) => Promise<void>) {
	const o = await orchestrate(options);
	try {
		await body(o);
		if (o.networkAttempts.length) throw new Error(`network access: ${o.networkAttempts.join(", ")}`);
	} finally {
		await o.dispose();
	}
}

/** A repository of its own, on `main`, with branch `t/1` (same commit) and a commit identity. */
export function targetRepo(files: Record<string, string> = { README: "target\n" }): string {
	const repo = tempDir("target");
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@t");
	// Pi's docs are mirrored at their host path: in a checkout under /workspace that falls inside the double's /workspace.
	for (const [path, content] of Object.entries({ ".gitignore": "/node_modules/\n/.worktrees/\n", ...files })) writeFileSync(join(repo, path), content);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "init");
	git(repo, "branch", "t/1");
	return repo;
}

/** A command that commits `who`, in the file `quem`. */
export const commit = (who: string) => `echo ${who} > quem && git add quem && git commit -qm ${who}`;

/** Resolves once no Sandbox, anchor or registry entry is left. */
export const gone = (o: Orchestrator) =>
	o.until(async () => (await o.adapter.list()).length === 0 && o.anchors().length === 0 && readEntries().length === 0, "the Sandbox to be deleted");

/** Resolves once the one Sandbox is stopped and held by no `pi`. */
export const kept = (o: Orchestrator) =>
	o.until(async () => (await o.states()).join() === "stopped" && o.anchors().length === 0 && readEntries()[0]?.pid === undefined, "the Sandbox to be kept");
