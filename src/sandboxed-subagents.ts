// `sandbox_subagent` (ADR-0016): in an ordinary session with `subagentSandboxes` on, launches a pi-subagents agent
// that works in a Sandbox of its own, opened from a branch of a host repository. The agent's model loop stays in this
// process; pi-subagents asks this provider for its directory (an anchor) when it starts, which is when the Sandbox opens.
import { execFile, execFileSync } from "node:child_process";
import { createReadStream, rmSync } from "node:fs";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workspace, WorkspaceDisposeOutcome, WorkspaceDisposeResult, WorkspaceProvider, WorkspacePrepareContext } from "@gotgenes/pi-subagents";
import { type Static, Type } from "typebox";
import type { SandboxAdapter } from "./adapter.ts";
import { OUTBOX, outboxDir, outboxReport, packFiles, printable, resolveFiles, syncOutbox } from "./agent-files.ts";
import { createAnchor, isAnchored, removeAnchor, removeDeadLeftovers } from "./anchor.ts";
import { registerRootUi, serialized } from "./approval.ts";
import { type CheckoutSource, checkoutSource, NO_HOOKS } from "./checkout.ts";
import { readConfig } from "./config.ts";
import { requireAdapterConsent, requireLambdaMicrovmSizeConsent } from "./consent.ts";
import { githubCredentialStatus } from "./github.ts";
import { type ResolvedProfile, resolveProfile } from "./profile.ts";
import { deleteEntry, pidAlive, readEntries, readEntry, type RegistryAgent, type RegistryEntry, updateEntry } from "./registry.ts";
import { parentSessionId, SandboxConnection } from "./sandbox.ts";
import { type AgentLink, agentLinks, confirmedChildren } from "./sandboxed-child.ts";
import { openSandbox, type SetupLog, step } from "./setup.ts";
import { type Leftover, type SyncResult, syncCommits, within } from "./sync.ts";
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
	/** Where the branch starts or, continuing, its last commit on the host: the anchor's instructions come from it. */
	commit: string;
	refs: Record<string, string>;
	profile: ResolvedProfile;
	/** The code to copy; a continued Sandbox gets none. */
	checkout?: CheckoutSource;
	/** The host paths of `files`, and the copy of them to send. */
	files: string[];
	pack: { dir: string; archive: string };
	/** The Sandbox of `continue`, as recorded when it was asked for. */
	kept?: { sandboxId: string; agent: RegistryAgent };
}

/** What the last sync of an Orchestrator session's agent found: its commits' and, when it failed, why the Outbox's did. */
type AgentSync = SyncResult & { outbox?: string };

/** One Sandbox, across adapters. */
const sandboxKey = (adapter: string, id: string) => `${adapter}:${id}`;

const dropPack = ({ pack }: Request) => rmSync(pack.dir, { recursive: true, force: true });

const run = promisify(execFile);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long the last sync of an agent may take; its Sandbox is kept when it does not finish. */
const LAST_SYNC_MS = 60_000;
/** How long the end of an agent waits for each other step: a resume, a `files` send, a stop, a destroy. */
const STEP_MS = 30_000;
/** A create takes longer than those, and one given up on leaves a Sandbox this `pi` may not live to destroy. */
const CREATE_MS = 60_000;

const LEFT: Record<Leftover, string> = { uncommitted: "uncommitted changes", detached: "commits outside a branch", stash: "a stash", submodule: "unsaved work in a submodule" };

/** Whether destroying the Sandbox would lose nothing; what a sync could not find out counts as something to lose. */
const nothingLeft = (sync: AgentSync) => sync.ok && sync.leftovers?.length === 0 && sync.outbox === undefined;

const STOPPED = "the agent was stopped";

/**
 * Why an agent was interrupted, from its record's status and the outcome given to the workspace (spec #130,
 * «Fim de vida»: neither is enough alone); undefined when it finished.
 */
function interruption(outcome: string, status: string | undefined): string | undefined {
	// No record, or `completed` already: the session of an agent that asked and was never answered is released.
	if (outcome === "completed" && (status === undefined || status === "running" || status === "completed")) return undefined;
	if (status === "error" || outcome === "error") return "the agent failed with an error";
	if (outcome === "aborted") return "the agent reached its turn limit";
	return STOPPED;
}

/** Of a Sandboxed subagent's info lines, those the orchestrator's user sees; warnings and errors always pass. */
const SHOWN = /^pi-sbx · (opening |ready in |image: (building|waiting) )/;

class SandboxedAgent implements AgentLink {
	readonly id: string;
	readonly hostCwd: string;
	readonly ctx: ExtensionContext;
	/** The orchestrator's hold on the Sandbox. */
	private held?: SandboxConnection;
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
	/** A taken-over Sandbox's resume or `files` send under way: either can turn it on. */
	private turningOn?: Promise<unknown>;
	private opening?: Promise<unknown>;
	private ending?: Promise<void>;
	private discarding?: Promise<void>;
	/** What the last turn's sync found. */
	private turn?: AgentSync;
	/** The state of `/outbox` the host's folder holds. */
	private brought?: string;
	/** The syncs, one at a time: a turn's and the last one use the same files in the Sandbox. */
	private syncs: Promise<unknown> = Promise.resolve();
	private readonly deadline = new AbortController();
	/** The orchestrator's terminal is gone: there is no time to wait for anything but the stop. */
	private readonly hangup: AbortSignal;

	constructor(id: string, request: Request, service: SubagentsService, orchestrator: ExtensionContext, hangup: AbortSignal) {
		this.hangup = hangup;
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

	get description() {
		return this.request.description;
	}

	/** The id of the agent that opened the Sandbox: its refs and Outbox stay where they are. */
	get prefix() {
		return this.request.kept?.agent.ids[0] ?? this.id;
	}

	get continued() {
		return this.request.kept !== undefined;
	}

	/** The Sandbox this agent has, or is to take over. */
	get sandbox() {
		const id = this.request.kept?.sandboxId ?? this.sandboxId;
		return id === undefined ? undefined : sandboxKey(this.adapterName, id);
	}

	/** Still uses its Sandbox: queued, running or waiting for an answer, and its end not under way. */
	get busy() {
		if (this.ending || this.discarding) return false;
		const status = this.service.getRecord(this.id)?.status;
		return status === "queued" || status === "running" || (status === "completed" && this.held !== undefined);
	}

	/** For an agent not busy: resolves once its Sandbox is let go, ending its life if that is due. */
	async released() {
		if (this.held) return this.endNow();
		await this.opening;
		await this.ending;
		await this.discarding;
	}

	get branch() {
		return this.request.branch;
	}

	get refs() {
		return Object.keys(this.request.refs).filter((ref) => ref !== this.request.branch);
	}

	get files() {
		return this.request.files;
	}

	get adapterName() {
		return this.request.profile.adapterName;
	}

	/** What the agent's session reaches the Sandbox through: nothing once its life is ending. */
	get connection() {
		return this.ending ? undefined : this.held;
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

	async syncTurn() {
		// An idle-stopped Sandbox had nothing reach it: nothing to sync, and no reason to resume it.
		if (this.closed || !this.connection?.handle || this.connection.idleStopped) return;
		await this.sync((result) => (this.turn = result));
	}

	private sync(done: (result: AgentSync) => void = () => {}): Promise<AgentSync> {
		const signal = AbortSignal.any([this.deadline.signal, this.hangup]);
		const next = this.syncs.then(async () => {
			const result: AgentSync = await syncCommits(this.held!, this.ctx, { repo: this.request.repo, prefix: this.prefix, signal });
			try {
				this.brought = await syncOutbox(this.held!, this.ctx, this.prefix, this.brought, signal);
			} catch (error) {
				// The host's folder may be half written.
				this.brought = undefined;
				result.outbox = message(error).slice(0, 500);
				this.log(`pi-sbx · outbox: could not bring it to the host: ${result.outbox}`, "warning");
			}
			if (result.uncommitted !== undefined) this.writeEntry((entry) => (entry.uncommitted = result.uncommitted));
			done(result);
			return result;
		});
		this.syncs = next.catch(() => {});
		return next;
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
		const { repo, commit, branch, profile } = this.request;
		// The step that failed is the last error line.
		let failedStep: string | undefined;
		const log: SetupLog = (line, type = "info") => {
			if (type === "error") failedStep = line;
			this.log(line, type);
		};
		try {
			this.checkWanted();
			log(`pi-sbx · opening ${this.continued ? "the kept Sandbox" : "a Sandbox"} for ${branch}…`);
			for (const warning of profile.warnings ?? []) log(`pi-sbx · ${warning}`, "warning");
			this.anchor = await createAnchor(repo, commit);
			this.checkWanted();
			agentLinks.set(this.anchor, this);
			const { id, optionalClis } = this.request.kept ? await this.reopen(log, this.request.kept) : await this.create(log);
			this.checkWanted();
			const connection = new SandboxConnection({}, {}, undefined, (notice) => this.tell?.(notice));
			connection.holdForAgent(this.ctx, {
				adapterName: profile.adapterName,
				profile: profile.name,
				adapter: profile.adapter,
				idleStopMinutes: profile.idleStopMinutes,
				id,
				optionalClis,
			});
			this.held = connection;
			this.writeEntry((entry) => {
				delete entry.agent!.opening;
				entry.agent!.optionalClis = optionalClis;
			});
			return { cwd: this.anchor, dispose: (outcome) => this.dispose(outcome) };
		} catch (error) {
			await this.discard();
			// The anchor may not have existed yet when a discard already under way looked for it.
			this.removeAnchor();
			throw new Error(failedStep ?? message(error), { cause: error });
		}
	}

	/** A new Sandbox, with the code and the `files` in it. */
	private create(log: SetupLog) {
		const { profile, checkout } = this.request;
		return openSandbox(profile, log, checkout, {
			beforeCreate: () => {
				this.checkWanted();
				this.creating = true;
			},
			copied: async (id) => {
				this.checkWanted();
				await this.sendFiles(log, id);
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
	}

	/** Takes the kept Sandbox and turns it on; one another `pi` holds by now is not touched. */
	private async reopen(log: SetupLog, { sandboxId: id, agent }: NonNullable<Request["kept"]>) {
		const { adapter, adapterName } = this.request.profile;
		this.checkWanted();
		const entry = readEntry(adapterName, id);
		if (!entry?.agent) throw new Error(`Sandbox ${id} is no longer recorded`);
		if (pidAlive(entry.pid)) throw new Error(`another pi took Sandbox ${id} first (PID ${entry.pid})`);
		// shortcut: no lock across processes, so two `pi` claiming in the same instant both pass; add one if that happens.
		updateEntry(adapterName, id, this.request.repo, (entry) => {
			entry.pid = process.pid;
			entry.agent!.ids = [...new Set([...entry.agent!.ids, this.id])];
			entry.agent!.description = this.request.description;
			delete entry.agent!.discard;
		});
		this.sandboxId = id;
		const resuming = step(log, "sandbox", async () => {
			const found = (await adapter.list()).find((s) => s.id === id);
			if (!found) throw new Error(`Sandbox ${id} no longer exists`);
			if (found.state === "stopped") await adapter.resume(id);
			return `resumed ${id}`;
		});
		this.turningOn = resuming;
		await resuming;
		this.checkWanted();
		if (this.request.files.length) await this.sendFiles(log, id);
		else this.dropFiles();
		return { id, optionalClis: agent.optionalClis ?? [] };
	}

	private async sendFiles(log: SetupLog, id: string) {
		await step(log, "files", async () => {
			const archive = createReadStream(this.request.pack.archive).on("error", () => {});
			const sending = this.request.profile.adapter.send(id, archive, "/").finally(() => archive.destroy());
			this.turningOn = sending;
			await sending;
			return "sent";
		});
		this.dropFiles();
	}

	/** pi-subagents' notice that the agent is over: it must answer at once and never throw. */
	private dispose({ status }: WorkspaceDisposeOutcome): WorkspaceDisposeResult | undefined {
		let why: string | undefined = STOPPED;
		let resultAddendum: string | undefined;
		try {
			why = interruption(status, this.service.getRecord(this.id)?.status);
			resultAddendum = this.report(why);
		} catch (error) {
			this.log(`pi-sbx · could not report the agent's commits: ${message(error)}`, "warning");
		}
		void this.end(why);
		return resultAddendum === undefined ? undefined : { resultAddendum };
	}

	/** What the agent's result says, from what its turns found: where its commits are and what becomes of its Sandbox. */
	private report(why: string | undefined): string {
		const lines = this.cause ? [`The agent was stopped: ${this.cause}`] : [];
		if (this.hasStarted) {
			const prefix = `refs/sbx/${this.prefix}/`;
			const refs = hostRefs(this.request.repo, this.prefix);
			if (refs === undefined) lines.push(`${this.request.repo} is gone, or is not a git checkout any more: no commit can reach it.`);
			else lines.push(refs ? `Commits on the host, in ${this.request.repo}:\n${refs}` : `No new commit reached the host (${prefix} is empty).`);
			if (why && refs !== undefined) lines.push("These refs may still advance.");
			const files = outboxReport(this.prefix);
			if (files) lines.push(files);
			const reasons = [
				why,
				refs === undefined ? `the repository ${this.request.repo} is gone` : undefined,
				this.turn && !this.turn.ok ? "the last sync failed" : undefined,
				this.turn?.outbox !== undefined ? `the Outbox could not be brought to the host (${printable(this.turn.outbox)})` : undefined,
				...(this.turn?.leftovers ?? []).map((left) => LEFT[left]),
			].filter(Boolean);
			const sandbox = `${this.adapterName} ${this.sandboxId}`;
			if (reasons.length) {
				lines.push(`Its Sandbox is stopped and kept, ${sandbox} (see \`pi-sbx list\`): ${reasons.join(", ")}.`, `continue: "${this.id}"`);
			} else lines.push(`Its Sandbox, ${sandbox}, holds nothing else: it is deleted, unless the last sync finds something to save.`);
		}
		return lines.length ? `\n\n---\n${lines.join("\n")}` : "";
	}

	/** The orchestrator is closing. */
	close(): Promise<void> {
		this.closed = true;
		// A running agent stops operating in the Sandbox before the last sync.
		if (this.held && !this.ending && this.service.getRecord(this.id)?.status === "running") this.service.abort(this.id);
		return this.endNow();
	}

	/** Ends the agent's life from what its record says, without a notice from pi-subagents. */
	private endNow(): Promise<void> {
		const status = this.service.getRecord(this.id)?.status;
		// Gone from the registry without a notice: nothing says it finished.
		return this.end(status === undefined ? STOPPED : interruption("completed", status));
	}

	/** The one end of the agent's Sandbox and anchor, whoever asks first; `why` it was interrupted, if it was. */
	end(why: string | undefined): Promise<void> {
		this.closed = true;
		return (this.ending ??= this.finish(why).catch((error) => this.log(`pi-sbx · could not end the agent's Sandbox: ${message(error)}`, "warning")));
	}

	private async finish(why: string | undefined) {
		if (!this.held) {
			// Still opening. An image build is not waited for (nothing is created after it); a create in flight is.
			if (this.creating && this.sandboxId === undefined) {
				try {
					await within(CREATE_MS, this.opening!, this.hangup);
				} catch {
					// Not `discard`, which runs once: the opening's own destroys the Sandbox, should it still come.
					return this.log("pi-sbx · the Sandbox being created did not answer: it ends on the adapter's own deadline", "warning");
				}
			}
			return this.discard();
		}
		// It never ran: nothing of its own is in the Sandbox.
		if (!this.hasStarted) return this.discard();
		const timer = setTimeout(() => this.deadline.abort(), LAST_SYNC_MS);
		// A sync that cannot even run leaves the Sandbox to be stopped and kept, like a failed one.
		const last = await this.sync()
			.catch((): AgentSync => ({ ok: false, moved: [] }))
			.finally(() => clearTimeout(timer));
		if (this.deadline.signal.aborted) this.log(`pi-sbx · the last sync did not finish in ${LAST_SYNC_MS / 1000}s`, "warning");
		const clean = !this.turn || nothingLeft(this.turn);
		if (!why && clean) {
			if (nothingLeft(last)) return this.discard();
			// The agent's result said it would be deleted.
			this.log(`pi-sbx · the agent's Sandbox is kept: the last sync ${last.ok && last.outbox === undefined ? "found something to save" : "failed"}`, "warning");
		}
		await this.stopHeld();
		this.removeAnchor();
	}

	private async stopHeld() {
		await this.held?.stop(this.ctx, (line) => this.log(line, "warning"), { ms: STEP_MS, hurry: this.hangup });
	}

	/** Destroys the Sandbox; one taken over by an agent that never started is stopped and kept instead. */
	private discard(): Promise<void> {
		return (this.discarding ??= (async () => {
			this.dropFiles();
			if (this.continued && !this.hasStarted) {
				await this.giveBack();
				return this.removeAnchor();
			}
			await this.stopHeld();
			const { adapter, adapterName } = this.request.profile;
			const id = this.sandboxId;
			if (id !== undefined) {
				try {
					await within(STEP_MS, adapter.destroy(id));
					deleteEntry(adapterName, id);
				} catch (error) {
					const kept = await within(STEP_MS, adapter.list(), this.hangup).then((all) => all.some((s) => s.id === id), () => true);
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

	/** Leaves a Sandbox taken over as it was found: stopped, with no holder. */
	private async giveBack() {
		const id = this.sandboxId;
		if (id === undefined) return;
		const { adapter, adapterName } = this.request.profile;
		const warn = (error: unknown) => this.log(`pi-sbx · could not stop Sandbox ${id}: ${message(error)}`, "warning");
		// Stopping before a resume or a `files` send is over could leave it running.
		const turnedOn = this.turningOn?.then(() => {}, () => {});
		if (turnedOn) {
			await within(STEP_MS, turnedOn, this.hangup).catch(() => {
				// Stopped now, and again once it is over, unless someone took it meanwhile.
				void turnedOn.then(async () => {
					if (readEntry(adapterName, id)?.pid === undefined) await adapter.stop(id);
				}).catch(warn);
			});
		}
		const holder = readEntry(adapterName, id)?.pid;
		if (holder !== process.pid && pidAlive(holder)) return;
		if (this.held) return this.stopHeld();
		await within(STEP_MS, adapter.stop(id)).catch(warn);
		this.writeEntry((entry) => delete entry.pid);
	}

	/** The copy of `files`, no longer to be sent. */
	dropFiles() {
		dropPack(this.request);
	}

	private removeAnchor() {
		if (!this.anchor) return;
		agentLinks.delete(this.anchor);
		removeAnchor(this.anchor);
	}

	private writeEntry(change: (entry: RegistryEntry) => void) {
		const { profile, repo, description, branch, commit, kept } = this.request;
		try {
			updateEntry(profile.adapterName, this.sandboxId!, repo, (entry) => {
				entry.agent ??= { ids: [...new Set([this.prefix, this.id])], description, branch, commit: kept?.agent.commit ?? commit, profile: profile.name };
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
	repo: Type.Optional(Type.String({ description: "Path of the git checkout on the user's machine whose code the agent works on; required without `continue`" })),
	branch: Type.Optional(Type.String({ description: "Branch the agent works on, under that name, in its Sandbox; required without `continue`" })),
	continue: Type.Optional(
		Type.String({
			description:
				"Id of an agent whose Sandbox was kept: the new agent takes it over, with the files as they were left. Excludes `repo`, `branch`, `from`, `refs` and `profile`",
		}),
	),
	from: Type.Optional(Type.String({ description: "Commit where a new branch starts; only for a branch that does not exist yet" })),
	refs: Type.Optional(Type.Array(Type.String(), { description: "Other local branches of the repository the agent gets too" })),
	profile: Type.Optional(Type.String({ description: "Sandbox profile of the repository (default: its default one)" })),
	subagent_type: Type.Optional(Type.String({ description: "Agent type, as in `subagent` (default general-purpose)" })),
	model: Type.Optional(Type.String({ description: "Model, as in `subagent`" })),
	thinking: Type.Optional(Type.String({ description: "Thinking level, as in `subagent`" })),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "Files and directories of the user's machine to copy to the same absolute paths in the Sandbox, for what is not in git",
		}),
	),
});

type Params = Static<typeof parameters>;

const git = async (cwd: string, ...args: string[]) => (await run("git", [...NO_HOOKS, ...args], { cwd })).stdout.trim();

/** The token and the consents a Sandbox of `profile` needs, asked in the orchestrator's UI. */
async function approve(ctx: ExtensionContext, repo: string, profile: ResolvedProfile): Promise<void> {
	githubCredentialStatus(repo);
	// Under the key `pi-sbx` would use in that checkout; one launch at a time, so once.
	const consentCtx = { cwd: repo, hasUI: ctx.hasUI, ui: ctx.ui } as ExtensionContext;
	const consent = async () => {
		await requireAdapterConsent(consentCtx, profile);
		await requireLambdaMicrovmSizeConsent(consentCtx, profile);
	};
	await (ctx.hasUI ? serialized(ctx.ui, consent) : consent());
}

/** Checks everything that can be checked without creating anything, asks for consent, and pins branches to commits. */
async function prepareRequest(ctx: ExtensionContext, params: Params, adapters: Record<string, SandboxAdapter>): Promise<Request> {
	for (const field of ["repo", "branch"] as const) {
		if (params[field] === undefined) throw new Error(`"${field}" is required without "continue"`);
	}
	const path = hostPath(ctx, params.repo!);
	const repo = await git(path, "rev-parse", "--show-toplevel").catch(() => {
		throw new Error(`${path} is not a git checkout`);
	});
	const commitOf = (rev: string) => git(repo, "rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{commit}`).catch(() => undefined);
	const { from } = params;
	const branch = params.branch!;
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
		// `rev-parse` alone takes `main~0`; `show-ref --verify` takes only the name of a branch.
		const sha = await git(repo, "show-ref", "--verify", "--hash", "--", `refs/heads/${ref}`).catch(() => undefined);
		if (!sha) throw new Error(`"refs": ${ref} is not a local branch of ${repo}`);
		refs[ref] = sha;
	}
	const files = await resolveFiles(ctx, params.files ?? []);
	const profile = resolveProfile(repo, { profile: params.profile }, adapters);
	await approve(ctx, repo, profile);
	const checkout = { ...checkoutSource(repo, profile), request: { branch, commit, refs } };
	// Last, so that nothing is left by a refusal.
	const pack = await packFiles(files);
	return { description: params.description, repo, branch, commit, refs, profile, checkout, files, pack };
}

/** The request of a `continue`, from the Sandbox's registry entry; throws when it cannot be taken over. */
async function prepareContinue(
	ctx: ExtensionContext,
	params: Params,
	adapters: Record<string, SandboxAdapter>,
	entry: RegistryEntry,
): Promise<Request> {
	const { adapter: adapterName, sandboxId, repository: repo } = entry;
	const agent = entry.agent!;
	const { branch, ids } = agent;
	if (pidAlive(entry.pid)) throw new Error(`Sandbox ${sandboxId} is in use by agent "${agent.description}" (pi PID ${entry.pid})`);
	if (agent.opening) throw new Error(`Sandbox ${sandboxId} cannot be continued: its first opening did not finish, so code or dependencies may be missing`);
	await git(repo, "rev-parse", "--git-dir").catch(() => {
		throw new Error(`${repo}, the repository of Sandbox ${sandboxId}, is gone or is not a git checkout any more: nothing was launched`);
	});
	const files = await resolveFiles(ctx, params.files ?? []);
	const profile = resolveProfile(repo, agent.profile === undefined ? { adapter: adapterName } : { profile: agent.profile }, adapters);
	if (profile.adapterName !== adapterName) {
		throw new Error(`profile "${agent.profile}" now uses adapter ${profile.adapterName}, and Sandbox ${sandboxId} is of adapter ${adapterName}`);
	}
	if (!(await profile.adapter.list()).some((s) => s.id === sandboxId)) throw goneError(repo, ids[0]!, `${adapterName} ${sandboxId}`);
	await approve(ctx, repo, profile);
	const brought = await git(repo, "rev-parse", "--verify", "-q", `refs/sbx/${ids[0]}/${branch}`).catch(() => undefined);
	const pack = await packFiles(files);
	return { description: params.description, repo, branch, commit: brought ?? agent.commit, refs: {}, profile, files, pack, kept: { sandboxId, agent } };
}

/** The refs under `refs/sbx/<prefix>/` of `repo`, one per line; undefined when it cannot be read. */
function hostRefs(repo: string, prefix: string): string | undefined {
	try {
		return execFileSync("git", [...NO_HOOKS, "for-each-ref", "--format=%(refname) %(objectname:short)", `refs/sbx/${prefix}/`], {
			cwd: repo,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

function goneError(repo: string, prefix: string, sandbox: string): Error {
	const refs = hostRefs(repo, prefix);
	const where =
		refs === undefined
			? `Its commits cannot be looked up: ${repo} is gone, or is not a git checkout any more.`
			: refs
				? `Its commits are in ${repo}:\n${refs}`
				: `No commit of it reached ${repo} (refs/sbx/${prefix}/ is empty).`;
	return new Error(`Sandbox ${sandbox} no longer exists. ${where}`);
}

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
		if (own?.sandbox) throw goneError(own.repo, own.prefix, own.sandbox.replace(":", " "));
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
					throw new Error(`${TOOL} cannot give its agents a Sandbox: ${message(error)}`);
				}
				removeDeadLeftovers();
				if (!process.listeners("SIGHUP").includes(onHangup)) process.on("SIGHUP", onHangup);
				let request: Request;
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
