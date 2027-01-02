// One Sandboxed subagent as its Orchestrator session runs it (ADR-0016): the opening of its Sandbox, the syncs after
// its turns and the one end of its life.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workspace, WorkspaceDisposeOutcome, WorkspaceDisposeResult, WorkspaceProvider } from "@gotgenes/pi-subagents";
import { outboxReport, printable, syncOutbox } from "./agent-files.ts";
import { createAnchor, removeAnchor } from "./anchor.ts";
import { sendArchive } from "./checkout.ts";
import { deleteEntry, pidAlive, readEntry, type RegistryEntry, updateEntry } from "./registry.ts";
import { SandboxConnection } from "./sandbox.ts";
import { type AgentLink, agentLinks } from "./sandboxed-child.ts";
import { dropPack, hostRefs, type Launch } from "./sandboxed-launch.ts";
import { errorMessage, openSandbox, type SetupLog, step } from "./setup.ts";
import { syncCommits, type SyncResult, type Unsaved } from "./sync.ts";
import { within } from "./wait.ts";

/** What this extension uses of pi-subagents' public service; taken from `globalThis`, never imported. */
export interface SubagentsService {
	spawn(type: string, prompt: string, options: { description: string; model?: string; thinkingLevel?: string; foreground: boolean }): string;
	getRecord(id: string): { status: string } | undefined;
	abort(id: string): boolean;
	registerWorkspaceProvider(provider: WorkspaceProvider): () => void;
}

/** What the last sync of an Orchestrator session's agent found: its commits' and, when it failed, why the Outbox's did. */
type AgentSync = SyncResult & { outbox?: string };

/** One Sandbox, across adapters. */
export const sandboxKey = (adapter: string, id: string) => `${adapter}:${id}`;

/** How long the last sync of an agent may take; its Sandbox is kept when it does not finish. */
const LAST_SYNC_MS = 60_000;
/** How long the end of an agent waits for each other step: a resume, a `files` send, a stop, a destroy. */
const STEP_MS = 30_000;
/** A create takes longer than those, and one given up on leaves a Sandbox this `pi` may not live to destroy. */
const CREATE_MS = 60_000;

const LEFT: Record<Unsaved, string> = { uncommitted: "uncommitted changes", detached: "commits outside a branch", stash: "a stash", submodule: "unsaved work in a submodule" };

/** Whether destroying the Sandbox would lose nothing; what a sync could not find out counts as something to lose. */
const nothingLeft = (sync: AgentSync) => sync.ok && sync.unsaved?.length === 0 && sync.outbox === undefined;

const STOPPED = "the agent was stopped";

/**
 * Why an agent was interrupted, from its record's status and the outcome given to the workspace (spec #130,
 * «Fim de vida»: neither is enough alone); undefined when it finished.
 */
export function interruption(outcome: string, status: string | undefined): string | undefined {
	// No record, or `completed` already: the session of an agent that asked and was never answered is released.
	if (outcome === "completed" && (status === undefined || status === "running" || status === "completed")) return undefined;
	if (status === "error" || outcome === "error") return "the agent failed with an error";
	if (outcome === "aborted") return "the agent reached its turn limit";
	return STOPPED;
}

/** Of a Sandboxed subagent's info lines, those the orchestrator's user sees; warnings and errors always pass. */
const SHOWN = /^pi-sbx · (opening |ready in |image: (building|waiting) )/;

export class SandboxedAgent implements AgentLink {
	readonly id: string;
	readonly hostCwd: string;
	readonly ctx: ExtensionContext;
	/** The orchestrator's hold on the Sandbox. */
	private held?: SandboxConnection;
	confirmed = false;
	private tell?: (message: string) => void;
	private readonly request: Launch;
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
	private lastTurn?: AgentSync;
	/** The state of `/outbox` the host's folder holds. */
	private hostOutbox?: string;
	/** The syncs, one at a time: a turn's and the last one use the same files in the Sandbox. */
	private syncs: Promise<unknown> = Promise.resolve();
	private readonly deadline = new AbortController();
	/** The orchestrator's terminal is gone: there is no time to wait for anything but the stop. */
	private readonly hangup: AbortSignal;

	constructor(id: string, request: Launch, service: SubagentsService, orchestrator: ExtensionContext, hangup: AbortSignal) {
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

	/** That Sandbox as a message names it. */
	get sandboxName() {
		return `${this.adapterName} ${this.request.kept?.sandboxId ?? this.sandboxId}`;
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
		await this.sync((result) => (this.lastTurn = result));
	}

	private sync(done: (result: AgentSync) => void = () => {}): Promise<AgentSync> {
		const signal = AbortSignal.any([this.deadline.signal, this.hangup]);
		const next = this.syncs.then(async () => {
			const result: AgentSync = await syncCommits(this.held!, this.ctx, { repo: this.request.repo, prefix: this.prefix, signal });
			try {
				this.hostOutbox = await syncOutbox(this.held!, this.ctx, this.prefix, this.hostOutbox, signal);
			} catch (error) {
				// The host's folder may be half written.
				this.hostOutbox = undefined;
				result.outbox = errorMessage(error).slice(0, 500);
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
			throw new Error(failedStep ?? errorMessage(error), { cause: error });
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
	private async reopen(log: SetupLog, { sandboxId: id, agent }: NonNullable<Launch["kept"]>) {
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
			const sending = sendArchive(this.request.profile.adapter, id, this.request.pack.archive, "/");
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
			this.log(`pi-sbx · could not report the agent's commits: ${errorMessage(error)}`, "warning");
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
				this.lastTurn && !this.lastTurn.ok ? "the last sync failed" : undefined,
				this.lastTurn?.outbox !== undefined ? `the Outbox could not be brought to the host (${printable(this.lastTurn.outbox)})` : undefined,
				...(this.lastTurn?.unsaved ?? []).map((left) => LEFT[left]),
			].filter(Boolean);
			const sandbox = this.sandboxName;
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
		return (this.ending ??= this.finish(why).catch((error) => this.log(`pi-sbx · could not end the agent's Sandbox: ${errorMessage(error)}`, "warning")));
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
		const clean = !this.lastTurn || nothingLeft(this.lastTurn);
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
						this.log(`pi-sbx · could not destroy Sandbox ${id}, remove it with \`pi-sbx prune\`: ${errorMessage(error)}`, "warning");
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
		const warn = (error: unknown) => this.log(`pi-sbx · could not stop Sandbox ${id}: ${errorMessage(error)}`, "warning");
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
			this.log(`pi-sbx · could not update the Sandbox registry: ${errorMessage(error)}`, "warning");
		}
	}
}
