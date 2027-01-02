// `sandbox_subagent` (ADR-0016): in an ordinary session with `subagentSandboxes` on, launches a pi-subagents agent
// that works in a Sandbox of its own, opened from a branch of a host repository. The agent's model loop stays in this
// process; pi-subagents asks this provider for its directory (an anchor) when it starts, which is when the Sandbox opens.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workspace, WorkspaceDisposeResult, WorkspaceProvider, WorkspacePrepareContext } from "@gotgenes/pi-subagents";
import { type Static, Type } from "typebox";
import type { SandboxAdapter } from "./adapter.ts";
import { createAnchor, isAnchored, removeAnchor } from "./anchor.ts";
import { registerRootUi, serialized } from "./approval.ts";
import { type CheckoutSource, checkoutSource, NO_HOOKS } from "./checkout.ts";
import { readConfig } from "./config.ts";
import { requireAdapterConsent, requireLambdaMicrovmSizeConsent } from "./consent.ts";
import { githubCredentialStatus } from "./github.ts";
import { type ResolvedProfile, resolveProfile } from "./profile.ts";
import { deleteEntry, type RegistryEntry, updateEntry } from "./registry.ts";
import { parentSessionId, SandboxConnection } from "./sandbox.ts";
import { type AgentLink, agentLinks, confirmedChildren } from "./sandboxed-child.ts";
import { openSandbox, type SetupLog } from "./setup.ts";
import { hostPath } from "./transfer.ts";

const TOOL = "sandbox_subagent";

/** What this extension uses of pi-subagents' public service; taken from `globalThis`, never imported. */
interface SubagentsService {
	spawn(type: string, prompt: string, options: { description: string; model?: string; thinkingLevel?: string; foreground: boolean }): string;
	getRecord(id: string): { status: string } | undefined;
	abort(id: string): boolean;
	registerWorkspaceProvider(provider: WorkspaceProvider): () => void;
}

/** A launch, fixed when it was asked for: the branches are commits by then. */
interface Request {
	description: string;
	repo: string;
	branch: string;
	commit: string;
	refs: Record<string, string>;
	profile: ResolvedProfile;
	checkout: CheckoutSource;
}

const run = promisify(execFile);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Of a Sandboxed subagent's info lines, those the orchestrator's user sees; warnings and errors always pass. */
const SHOWN = /^pi-sbx · (opening |ready in |image: building )/;

class SandboxedAgent implements AgentLink {
	readonly id: string;
	readonly hostCwd: string;
	readonly ctx: ExtensionContext;
	connection?: SandboxConnection;
	confirmed = false;
	private tell?: (message: string) => void;
	private readonly request: Request;
	private readonly service: SubagentsService;
	/** The session is closing, or this agent's life ended: nothing more is opened. */
	private closed = false;
	private hasStarted = false;
	/** Why the agent was stopped by us. */
	private cause?: string;
	private buildShown = false;
	private anchor?: string;
	private sandboxId?: string;
	/** `adapter.create` was called. */
	private creating = false;
	private opening?: Promise<unknown>;
	private ending?: Promise<void>;
	private discarding?: Promise<void>;

	constructor(id: string, request: Request, service: SubagentsService, orchestrator: ExtensionContext) {
		this.id = id;
		this.request = request;
		this.service = service;
		this.hostCwd = orchestrator.cwd;
		const ui = orchestrator.hasUI ? orchestrator.ui : undefined;
		const log: SetupLog = (line, type = "info") => {
			if (type === "info") {
				if (!SHOWN.test(line)) return;
				// One line per agent for a build, whatever the adapter reports.
				if (line.includes("image: building")) {
					if (this.buildShown) return;
					this.buildShown = true;
				}
			}
			const own = `[${request.description}] ${line}`;
			if (ui) ui.notify(own, type);
			else process.stderr.write(`${own}\n`);
		};
		// Stands for the agent's session in everything the orchestrator does for it: that session can be gone by then.
		this.ctx = {
			cwd: request.repo,
			hasUI: true,
			ui: { notify: log, setStatus: () => {} },
			sessionManager: { getSessionId: () => id, getSessionFile: () => undefined },
		} as unknown as ExtensionContext;
	}

	get repo() {
		return this.request.repo;
	}

	get branch() {
		return this.request.branch;
	}

	get refs() {
		return Object.keys(this.request.refs).filter((ref) => ref !== this.request.branch);
	}

	get adapterName() {
		return this.request.profile.adapterName;
	}

	confirm(tell: (message: string) => void) {
		this.confirmed = true;
		this.tell = tell;
	}

	started() {
		this.hasStarted = true;
	}

	fail(cause: string) {
		if (this.cause) return;
		this.cause = cause;
		this.log(`pi-sbx · the agent is stopped: ${cause}`, "error");
		this.service.abort(this.id);
	}

	recordTurn(uncommitted: boolean | undefined) {
		if (this.connection?.handle) this.writeEntry((entry) => (entry.uncommitted = uncommitted));
	}

	private log(line: string, type: "info" | "warning" | "error" = "info") {
		this.ctx.ui.notify(line, type);
	}

	/** Opens the Sandbox and resolves with the agent's workspace; a throw fails the agent, and nothing is left. */
	open(): Promise<Workspace> {
		const opening = this.openWorkspace();
		this.opening = opening.catch(() => {});
		return opening;
	}

	/** Throws when the agent was stopped, or this session is closing, since the opening began. */
	private checkWanted() {
		if (this.closed) throw new Error("the session is closing");
		if (this.service.getRecord(this.id)?.status !== "running") throw new Error("the agent was stopped");
	}

	private async openWorkspace(): Promise<Workspace> {
		const { repo, commit, branch, profile, checkout } = this.request;
		// The step that failed is the last error line.
		let failedStep: string | undefined;
		const log: SetupLog = (line, type = "info") => {
			if (type === "error") failedStep = line;
			this.log(line, type);
		};
		try {
			this.checkWanted();
			log(`pi-sbx · opening a Sandbox for ${branch}…`);
			for (const warning of profile.warnings ?? []) log(`pi-sbx · ${warning}`, "warning");
			this.anchor = await createAnchor(repo, commit);
			this.checkWanted();
			agentLinks.set(this.anchor, this);
			const { id, optionalClis } = await openSandbox(profile, log, checkout, {
				beforeCreate: () => {
					this.checkWanted();
					this.creating = true;
				},
				created: (id) => {
					this.sandboxId = id;
					this.writeEntry((entry) => {
						entry.pid = process.pid;
						entry.agent!.opening = true;
					});
					this.checkWanted();
				},
			});
			this.checkWanted();
			const connection = new SandboxConnection({}, {}, undefined, (notice) => this.tell?.(notice));
			connection.hold(this.ctx, {
				adapterName: profile.adapterName,
				profile: profile.name,
				adapter: profile.adapter,
				idleStopMinutes: profile.idleStopMinutes,
				id,
				optionalClis,
			});
			this.connection = connection;
			this.writeEntry((entry) => delete entry.agent!.opening);
			return { cwd: this.anchor, dispose: () => this.dispose() };
		} catch (error) {
			await this.discard();
			// The anchor may not have existed yet when a discard already under way looked for it.
			this.removeAnchor();
			throw new Error(failedStep ?? message(error), { cause: error });
		}
	}

	/** pi-subagents' notice that the agent is over: it must answer at once and never throw. */
	private dispose(): WorkspaceDisposeResult | undefined {
		let resultAddendum: string | undefined;
		try {
			resultAddendum = this.report();
		} catch (error) {
			this.log(`pi-sbx · could not report the agent's commits: ${message(error)}`, "warning");
		}
		void this.end();
		return resultAddendum === undefined ? undefined : { resultAddendum };
	}

	/** What the agent's result says: where its commits are and what became of its Sandbox. */
	private report(): string {
		const lines = this.cause ? [`The agent was stopped: ${this.cause}`] : [];
		if (this.hasStarted) {
			const prefix = `refs/sbx/${this.id}/`;
			const refs = execFileSync("git", [...NO_HOOKS, "for-each-ref", "--format=%(refname) %(objectname:short)", prefix], {
				cwd: this.request.repo,
				encoding: "utf8",
			}).trim();
			lines.push(refs ? `Commits on the host, in ${this.request.repo}:\n${refs}` : `No new commit reached the host (${prefix} is empty).`);
			lines.push(`Its Sandbox is stopped and kept: ${this.adapterName} ${this.sandboxId} (see \`pi-sbx list\`).`);
		}
		return lines.length ? `\n\n---\n${lines.join("\n")}` : "";
	}

	/** The one end of the agent's Sandbox and anchor, whoever asks first. */
	end(): Promise<void> {
		this.closed = true;
		return (this.ending ??= this.finish().catch((error) => this.log(`pi-sbx · could not end the agent's Sandbox: ${message(error)}`, "warning")));
	}

	private async finish() {
		if (!this.connection) {
			// Still opening. An image build is not waited for (nothing is created after it); a create in flight is.
			if (this.creating && this.sandboxId === undefined) await this.opening;
			return this.discard();
		}
		// It never ran: nothing of its own is in the Sandbox.
		if (!this.hasStarted) return this.discard();
		await this.connection.stop(this.ctx, (line) => this.log(line, "warning"));
		this.removeAnchor();
	}

	/** Destroys what this launch created. */
	private discard(): Promise<void> {
		return (this.discarding ??= (async () => {
			await this.connection?.stop(this.ctx, (line) => this.log(line, "warning"));
			const { adapter, adapterName } = this.request.profile;
			const id = this.sandboxId;
			if (id !== undefined) {
				try {
					await adapter.destroy(id);
					deleteEntry(adapterName, id);
				} catch (error) {
					const kept = await adapter.list().then((all) => all.some((s) => s.id === id), () => true);
					if (!kept) deleteEntry(adapterName, id);
					else {
						this.log(`pi-sbx · could not destroy Sandbox ${id}, remove it with \`pi-sbx prune\`: ${message(error)}`, "warning");
						this.writeEntry((entry) => {
							entry.agent!.discard = true;
							delete entry.pid;
						});
					}
				}
			}
			this.removeAnchor();
		})());
	}

	private removeAnchor() {
		if (!this.anchor) return;
		agentLinks.delete(this.anchor);
		removeAnchor(this.anchor);
	}

	private writeEntry(change: (entry: RegistryEntry) => void) {
		const { profile, repo, description, branch, commit } = this.request;
		try {
			updateEntry(profile.adapterName, this.sandboxId!, repo, (entry) => {
				entry.agent ??= { ids: [this.id], description, branch, commit, profile: profile.name };
				change(entry);
			});
		} catch (error) {
			this.log(`pi-sbx · could not update the Sandbox registry: ${message(error)}`, "warning");
		}
	}
}

const parameters = Type.Object({
	prompt: Type.String({ description: "The task for the agent" }),
	description: Type.String({ description: "A short description of the task (shown in the UI)" }),
	repo: Type.String({ description: "Path of the git checkout on the user's machine whose code the agent works on" }),
	branch: Type.String({ description: "Branch the agent works on, under that name, in its Sandbox" }),
	from: Type.Optional(Type.String({ description: "Commit where a new branch starts; only for a branch that does not exist yet" })),
	refs: Type.Optional(Type.Array(Type.String(), { description: "Other local branches of the repository the agent gets too" })),
	profile: Type.Optional(Type.String({ description: "Sandbox profile of the repository (default: its default one)" })),
	subagent_type: Type.Optional(Type.String({ description: "Agent type, as in `subagent` (default general-purpose)" })),
	model: Type.Optional(Type.String({ description: "Model, as in `subagent`" })),
	thinking: Type.Optional(Type.String({ description: "Thinking level, as in `subagent`" })),
});

type Params = Static<typeof parameters>;

/** Checks everything that can be checked without creating anything, asks for consent, and pins branches to commits. */
async function prepareRequest(ctx: ExtensionContext, params: Params, adapters: Record<string, SandboxAdapter>): Promise<Request> {
	const path = hostPath(ctx, params.repo);
	const git = async (cwd: string, ...args: string[]) => (await run("git", [...NO_HOOKS, ...args], { cwd })).stdout.trim();
	const repo = await git(path, "rev-parse", "--show-toplevel").catch(() => {
		throw new Error(`${path} is not a git checkout`);
	});
	const commitOf = (rev: string) => git(repo, "rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{commit}`).catch(() => undefined);
	const { branch, from } = params;
	await git(repo, "check-ref-format", `refs/heads/${branch}`).catch(() => {
		throw new Error(`"${branch}" is not a valid branch name`);
	});
	const tip = await commitOf(`refs/heads/${branch}`);
	if (tip && from !== undefined) throw new Error(`branch ${branch} already exists in ${repo}: leave out "from", or use another branch name`);
	if (!tip && from === undefined) throw new Error(`branch ${branch} does not exist in ${repo}: give "from", the commit where it starts`);
	const commit = tip ?? (await commitOf(from!));
	if (!commit) throw new Error(`"from": ${from} is not a commit of ${repo}`);
	const refs: Record<string, string> = {};
	for (const ref of params.refs ?? []) {
		const sha = await commitOf(`refs/heads/${ref}`);
		if (!sha) throw new Error(`"refs": ${ref} is not a local branch of ${repo}`);
		refs[ref] = sha;
	}
	const profile = resolveProfile(repo, { profile: params.profile }, adapters);
	githubCredentialStatus(repo);
	// Asked in the orchestrator's UI, under the key `pi-sbx` would use in that checkout; one launch at a time, so once.
	const consentCtx = { cwd: repo, hasUI: ctx.hasUI, ui: ctx.ui } as ExtensionContext;
	const consent = async () => {
		await requireAdapterConsent(consentCtx, profile);
		await requireLambdaMicrovmSizeConsent(consentCtx, profile);
	};
	await (ctx.hasUI ? serialized(ctx.ui, consent) : consent());
	const checkout = { ...checkoutSource(repo, profile), request: { branch, commit, refs } };
	return { description: params.description, repo, branch, commit, refs, profile, checkout };
}

export function registerSandboxedSubagents(pi: ExtensionAPI, adapters: Record<string, SandboxAdapter>) {
	/** Every launch of this session, by agent id. */
	const agents = new Map<string, SandboxedAgent>();
	let service: SubagentsService | undefined;
	let providing = false;
	let closed = false;
	let sessionId: string | undefined;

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
			const line = `${message(error)}; ${TOOL} is not available`;
			if (ctx.hasUI) ctx.ui.notify(line, "error");
			else process.stderr.write(`${line}\n`);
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
				"It runs in the background and gets only committed code. Its commits come back to that repository under " +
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
					throw new Error(`${TOOL} cannot give its agents a Sandbox: ${message(error)}`);
				}
				const request = await prepareRequest(toolCtx, params, adapters);
				if (closed || signal?.aborted) throw new Error("the launch was aborted; nothing was launched");
				const id = service.spawn(params.subagent_type ?? "general-purpose", params.prompt, {
					description: params.description,
					model: params.model,
					thinkingLevel: params.thinking,
					foreground: false,
				});
				// No await since `spawn`: the provider looks the id up after yielding.
				agents.set(id, new SandboxedAgent(id, request, service, toolCtx));
				const result =
					"Sandboxed subagent launched in the background.\n" +
					`Agent ID: ${id}\n` +
					`Its commits arrive in ${request.repo} as refs/sbx/${id}/${request.branch}, after each of its turns; no branch moves.`;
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
		if (agent?.connection && (status === "stopped" || status === "error")) void agent.end();
	};
	pi.events.on("subagents:failed", ended);
	pi.events.on("subagents:resumed", ended);

	// Whichever extension Pi tells first, this waits for every Sandbox to be stopped, or destroyed if still opening.
	pi.on("session_shutdown", async () => {
		closed = true;
		await Promise.all([...agents.values()].map((agent) => agent.end()));
	});
}
