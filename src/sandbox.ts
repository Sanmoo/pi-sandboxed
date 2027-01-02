// The session's link to its Sandbox. Every tool operation goes through `run`, which fails closed:
// without a reachable Sandbox it throws, and nothing ever falls back to the host.
import { writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CostEstimateNotPermittedError, formatCost, type SandboxAdapter } from "./adapter.ts";
import { requireAdapterConsent, requireCarryConsent, requireLambdaMicrovmSizeConsent } from "./consent.ts";
import { githubCredentialStatus } from "./github.ts";
import { IdleStop } from "./idle.ts";
import { lostStateNotice, RECORD_TYPE, reattach, type SandboxRecord, sandboxRecord, sandboxRecordInFile } from "./lifecycle.ts";
import { behindUpstreamNotice, checkoutSource } from "./checkout.ts";
import { repositoryRoot } from "./environment.ts";
import { readEntry, type RegistryEntry, updateEntry } from "./registry.ts";
import { type ProfileRequest, type ResolvedProfile, resolveProfile } from "./profile.ts";
import { openSandbox, setupLog } from "./setup.ts";
import { within } from "./sync.ts";

/** Where the checkout lives inside every Sandbox. */
export const WORKSPACE = "/workspace";
export const STATUS_KEY = "pi-sbx";

/** Shown as the adapter before the session's Sandbox profile is resolved. */
export const UNRESOLVED_ADAPTER = "unresolved";

export type SandboxStatus = "starting" | "running" | "stopped (idle)" | "resuming" | "unreachable";

/** The provider's spending figures come in five-minute windows. */
const COST_REFRESH_MS = 5 * 60_000;

/** Idle stop when the profile resolution gives no `idleStopMinutes`; adapters default to it too. */
export const DEFAULT_IDLE_STOP_MINUTES = 10;

/** How long before a Sandbox's end (`endsAt`) the user and the agent are warned to save their work. */
const ENDING_WARNINGS_MINUTES = [30, 5];

/** The operation found the root's Sandbox ended: it was replaced, and the operation was not run again. */
export class SandboxReplacedError extends Error {
	constructor(oldId: string, newId: string) {
		super(
			`The Sandbox ended (${oldId}): a new one was created from the checkout (${newId}), without the old one's state. ` +
				"This operation was not run in the new Sandbox, since it may have run in part in the old one: check its effect, then issue it again.",
		);
	}
}

export class SandboxUnreachableError extends Error {
	constructor(adapterName: string | undefined, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		super(`Sandbox unreachable (adapter ${adapterName ?? UNRESOLVED_ADAPTER}): ${reason}. Nothing was run on the host.`, { cause });
	}
}

export interface SandboxHandle {
	adapterName: string;
	/** The Sandbox profile it was opened with; undefined for the implicit one and an ad hoc `--adapter`. */
	profile?: string;
	adapter: SandboxAdapter;
	/** What the root's keepAlive passes on; undefined means the adapter's default. */
	idleStopMinutes?: number;
	id: string;
	/** Optional CLIs the Contract check found in the Sandbox (#13's context block reads them). */
	optionalClis: string[];
	/** The root's idle clock, for adapters that implement `keepAlive`; its in-process children share it. */
	idle?: IdleStop;
}

/** What the tools need of a session's Sandbox link. */
export type SandboxAccess = Pick<SandboxConnection, "run" | "attempt" | "repo">;

/**
 * Sandbox of each live session in this process, keyed by session id (ADR-0002). The root publishes its own;
 * a subagent child, which shares only `globalThis` with it, finds the root's here and registers it as well.
 */
const sessions = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:sessions")] ??= new Map()) as Map<
	string,
	SandboxHandle
>;

/** The parent session id of a subagent child (undefined in a root session); `/fork` and `/new` record a session file path there instead. */
export function parentSessionId(ctx: ExtensionContext): string | undefined {
	const parent = ctx.sessionManager.getHeader()?.parentSession;
	return parent && !isAbsolute(parent) ? parent : undefined;
}

export class SandboxConnection {
	/** Typed `--adapter` until the root resolves its profile (or a child finds the root's Sandbox). */
	adapterName?: string;
	private profile?: string;
	private readonly request: ProfileRequest;
	private readonly adapters: Record<string, SandboxAdapter>;
	private readonly appendEntry?: ExtensionAPI["appendEntry"];
	private readonly tell?: (message: string) => void;
	/** The root's resolved profile, to replace its Sandbox when it ends. */
	private resolved?: ResolvedProfile;
	/** A replacement of the root's ended Sandbox in progress, shared by the operations that found it gone. */
	private replacing?: Promise<void>;
	/** The warnings before the root's Sandbox ends. */
	private endingTimers: NodeJS.Timeout[] = [];
	private sandbox?: SandboxHandle;
	/** A Sandboxed subagent's session: looks its Sandbox up at every operation (`follow`). */
	private lookup?: () => SandboxHandle | undefined;
	/** The launch's repository, in a Sandboxed subagent's session, whose own directory is not a checkout. */
	repo?: string;
	/** This connection holds its Sandbox, and so stops it: a root session's, or an Orchestrator session's for a Sandboxed
	 * subagent. A child only borrows one. */
	private owned = false;
	/** Held for a Sandboxed subagent, whose registry entry names no session. */
	private forAgent = false;
	/** Ends the adapter's keepAlive of the root's Sandbox. */
	private release?: () => void;
	/** The root's Sandbox setup failed: the session is shutting down and must not run anything. */
	setupFailed = false;
	private failure: unknown = new Error("the Sandbox has not been started");
	/** Told to the agent once, before its next run. */
	private notice?: string;
	private status: SandboxStatus = "starting";
	/** The status line's Cost estimate segment; undefined shows none. */
	private cost?: string;
	/** Refreshes the root's Cost estimate; undefined once it no longer should. */
	private costTimer?: NodeJS.Timeout;
	/** This session has a run in progress, and that run waits on a dialog. */
	private running = false;
	private waiting = false;
	/** The repository root, as recorded in the ownership registry. */
	private repository?: string;
	/** Ends this session's hold on the idle clock. */
	private held?: () => void;

	/**
	 * `request` is what the user typed; `appendEntry` records the root's Sandbox in its session, so a resume reattaches
	 * it; `tell` gives the agent a message now (mid-run, or before its next prompt).
	 */
	constructor(
		request: ProfileRequest,
		adapters: Record<string, SandboxAdapter>,
		appendEntry?: ExtensionAPI["appendEntry"],
		tell?: (message: string) => void,
	) {
		this.request = request;
		this.adapterName = request.adapter;
		this.adapters = adapters;
		this.appendEntry = appendEntry;
		this.tell = tell;
	}

	/** Whether this connection holds an open Sandbox (see `owned`). */
	get ownsSandbox(): boolean {
		return this.owned && this.sandbox !== undefined;
	}

	/** Optional CLIs found in the session's Sandbox; undefined while it is not reachable. */
	get optionalClis(): string[] | undefined {
		return this.handle?.optionalClis;
	}

	/** The Sandbox the session's operations reach now. */
	get handle(): SandboxHandle | undefined {
		return this.lookup ? this.lookup() : this.sandbox;
	}

	/** Makes this a Sandboxed subagent session's link: a Sandbox that ended is never reached, and none is ever opened. */
	follow(lookup: () => SandboxHandle | undefined, repo: string | undefined, adapterName: string | undefined): void {
		this.lookup = lookup;
		this.repo = repo;
		this.adapterName = adapterName;
		this.failure = undefined;
	}

	/**
	 * Holds a Sandboxed subagent's Sandbox for its Orchestrator session: kept alive and idle-stopped like a root's,
	 * never replaced, and stopped only by `stop`.
	 */
	holdForAgent(ctx: ExtensionContext, sandbox: SandboxHandle): void {
		this.forAgent = true;
		this.owned = true;
		this.sandbox = sandbox;
		this.adapterName = sandbox.adapterName;
		this.profile = sandbox.profile;
		this.failure = undefined;
		this.attach(ctx, sandbox);
	}

	async start(ctx: ExtensionContext): Promise<void> {
		this.setStatus(ctx, "starting");
		try {
			const parentId = parentSessionId(ctx);
			this.owned = parentId === undefined;
			this.sandbox = parentId === undefined ? await this.open(ctx) : this.parentSandbox(ctx, parentId);
			this.adapterName = this.sandbox.adapterName;
			this.profile = this.sandbox.profile;
			if (this.owned) {
				this.attach(ctx, this.sandbox);
				this.register(ctx, this.sandbox);
			}
			sessions.set(ctx.sessionManager.getSessionId(), this.sandbox);
			this.setStatus(ctx, "running");
			if (this.owned) this.watchCost(ctx);
		} catch (error) {
			this.fail(ctx, error);
			if (this.owned) this.endSession(ctx, error);
		}
	}

	/** The root's hold on its Sandbox: keepAlive, the idle clock and the warnings before its end. */
	private attach(ctx: ExtensionContext, sandbox: SandboxHandle) {
		this.keepAlive(ctx, sandbox);
		if (sandbox.adapter.keepAlive) {
			const minutes = sandbox.idleStopMinutes ?? DEFAULT_IDLE_STOP_MINUTES;
			sandbox.idle = new IdleStop(minutes, { stop: () => this.idleStop(ctx, sandbox, minutes), resume: () => this.idleResume(ctx, sandbox) });
			this.holdIdleClock();
		}
		this.warnBeforeEnd(ctx, sandbox);
	}

	/** Ends what `attach` started, except the idle clock (shared with the children, closed by its owner). */
	private detach() {
		this.release?.();
		this.release = undefined;
		this.held?.();
		this.held = undefined;
		for (const timer of this.endingTimers) clearTimeout(timer);
		this.endingTimers = [];
	}

	/** Warns the user and the agent ENDING_WARNINGS_MINUTES before the Sandbox ends on its own, if it does. */
	private warnBeforeEnd(ctx: ExtensionContext, sandbox: SandboxHandle) {
		const { adapter, id } = sandbox;
		adapter.endsAt?.(id).then(
			(endsAt) => {
				if (!endsAt || this.sandbox !== sandbox || sandbox.id !== id) return;
				const warn = () => {
					const minutes = Math.max(1, Math.round((endsAt.getTime() - Date.now()) / 60_000));
					// A Sandboxed subagent's is never replaced.
					const after = this.forAgent
						? "Commit the work you want to keep now: after its end, its operations fail and no other Sandbox replaces it."
						: "Commit and push the work you want to keep now; the next use after its end creates a new Sandbox from the checkout, without the old one's state.";
					const message = `The Sandbox ends in about ${minutes} minute${minutes === 1 ? "" : "s"}: the ${adapter.name} adapter caps its life. ${after}`;
					setupLog(ctx)(`pi-sbx · ${message}`, "warning");
					this.tell?.(message);
				};
				const left = endsAt.getTime() - Date.now();
				// Of the warnings already due (a resumed session), only the latest is given.
				if (left > 0 && left <= ENDING_WARNINGS_MINUTES[0] * 60_000) warn();
				for (const minutes of ENDING_WARNINGS_MINUTES.filter((m) => left > m * 60_000)) {
					const timer = setTimeout(warn, left - minutes * 60_000);
					timer.unref?.();
					this.endingTimers.push(timer);
				}
			},
			(error) => setupLog(ctx)(`pi-sbx · could not read when the Sandbox ends, so no warning comes before: ${error instanceof Error ? error.message : String(error)}`, "warning"),
		);
	}

	/**
	 * After an operation on Sandbox `id` failed: when the root's Sandbox is gone (it ended), replaces it with a new one
	 * and resolves true. False when the Sandbox still exists (or cannot be listed).
	 */
	private async replaceIfGone(ctx: ExtensionContext, sandbox: SandboxHandle, id: string): Promise<boolean> {
		if (!this.owned || this.sandbox !== sandbox || !this.resolved) return false;
		if (sandbox.id === id && !this.replacing) {
			const listed = await sandbox.adapter.list().catch(() => undefined);
			if (!listed || listed.some((s) => s.id === id)) return false;
			if (sandbox.id === id) this.replacing ??= this.replace(ctx, sandbox, this.resolved).finally(() => (this.replacing = undefined));
		}
		await this.replacing;
		return sandbox.id !== id;
	}

	/** Opens a new Sandbox from the checkout in place of the root's ended one; the session stays open and records it. */
	private async replace(ctx: ExtensionContext, sandbox: SandboxHandle, profile: ResolvedProfile) {
		const old: SandboxRecord = { adapter: sandbox.adapterName, profile: sandbox.profile, sandboxId: sandbox.id, optionalClis: sandbox.optionalClis };
		this.detach();
		void sandbox.idle?.close();
		this.setStatus(ctx, "starting");
		const log = setupLog(ctx);
		log(`pi-sbx · sandbox: ${old.sandboxId} no longer exists; creating a new one`, "warning");
		await requireLambdaMicrovmSizeConsent(ctx, profile);
		await requireCarryConsent(ctx, profile.carry);
		const { id, optionalClis } = await openSandbox(profile, log, checkoutSource(ctx.cwd, profile));
		// Shut down meanwhile: the new Sandbox is kept stopped, like the session's.
		if (this.sandbox !== sandbox) {
			await sandbox.adapter.stop(id).catch(() => {});
			throw new Error("the session has shut down");
		}
		// In place: in-process children share the handle.
		Object.assign(sandbox, { id, optionalClis });
		this.appendEntry?.(RECORD_TYPE, { adapter: old.adapter, profile: old.profile, sandboxId: id, optionalClis } satisfies SandboxRecord);
		const notice = lostStateNotice(old, "ended");
		log(`pi-sbx · ${notice}`, "warning");
		this.tell?.(notice);
		this.attach(ctx, sandbox);
		this.register(ctx, sandbox);
		this.unwatchCost();
		this.watchCost(ctx);
		this.setStatus(ctx, "running");
	}

	/**
	 * Records in the ownership registry that this session attached the Sandbox and this `pi` holds it. Every write while
	 * held does, so an entry lost meanwhile comes back whole, never as one no session owns.
	 */
	private register(ctx: ExtensionContext, sandbox: SandboxHandle, change?: (entry: RegistryEntry) => void) {
		this.updateRegistry(ctx, sandbox, true, (entry) => {
			const session = { id: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() };
			// The latest to attach last: the one `prune` names as holding it.
			entry.sessions = [...entry.sessions.filter((s) => s.id !== session.id), session];
			entry.pid = process.pid;
			change?.(entry);
		});
	}

	/** The root's registry entry, best-effort: a failure only warns (prune then sees less). */
	private updateRegistry(ctx: ExtensionContext, sandbox: SandboxHandle, create: boolean, change: (entry: RegistryEntry) => void) {
		try {
			this.repository ??= repositoryRoot(ctx.cwd);
			updateEntry(sandbox.adapterName, sandbox.id, this.repository, change, create);
		} catch (error) {
			setupLog(ctx)(`pi-sbx · could not update the Sandbox registry: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}

	/** After a turn of a root session: whether it left uncommitted changes in the Sandbox (undefined: unknown). */
	recordTurn(ctx: ExtensionContext, uncommitted: boolean | undefined): void {
		if (this.owned && !this.forAgent && this.sandbox) this.register(ctx, this.sandbox, (entry) => (entry.uncommitted = uncommitted));
	}

	private keepAlive(ctx: ExtensionContext, sandbox: SandboxHandle) {
		this.release = sandbox.adapter.keepAlive?.(sandbox.id, (message) => setupLog(ctx)(message, "warning"), sandbox.idleStopMinutes);
	}

	/** The idle clock ran out: the Sandbox is stopped, and the agent told in its next run. */
	private async idleStop(ctx: ExtensionContext, sandbox: SandboxHandle, minutes: number): Promise<boolean> {
		this.release?.();
		this.release = undefined;
		try {
			await sandbox.adapter.stop(sandbox.id);
		} catch (error) {
			if (this.sandbox !== sandbox) return false;
			setupLog(ctx)(`pi-sbx · could not stop the idle Sandbox ${sandbox.id}: ${error instanceof Error ? error.message : String(error)}`, "warning");
			this.keepAlive(ctx, sandbox);
			return false;
		}
		// Shut down meanwhile: the session is gone.
		if (this.sandbox !== sandbox) return true;
		const notice =
			`The Sandbox was stopped after ${minutes} minute${minutes === 1 ? "" : "s"} without activity and is started again on use: ` +
			"processes that were running in it (dev servers, background jobs) ended; files were kept.";
		// Kept with a notice not yet told (a lost Sandbox), and told once however many idle stops come before the next run.
		if (!this.notice?.includes(notice)) this.notice = [this.notice, notice].filter(Boolean).join("\n\n");
		this.setStatus(ctx, "stopped (idle)");
		return true;
	}

	/** Starts the idle-stopped Sandbox again; a failure leaves it unreachable. */
	private async idleResume(ctx: ExtensionContext, sandbox: SandboxHandle): Promise<void> {
		this.setStatus(ctx, "resuming");
		try {
			await sandbox.adapter.resume(sandbox.id);
		} catch (error) {
			if (this.sandbox === sandbox) this.fail(ctx, error);
			throw error;
		}
		// Shut down meanwhile: nothing to keep alive.
		if (this.sandbox !== sandbox) return;
		this.keepAlive(ctx, sandbox);
		this.setStatus(ctx, "running");
	}

	/** Session activity (a prompt submitted, a `!` command): restarts the idle clock and resumes an idle-stopped Sandbox. */
	touch(): void {
		this.handle?.idle?.touch();
	}

	/** Whether the Sandbox is idle-stopped: nothing reached it since it stopped, so nothing in it changed. */
	get idleStopped(): boolean {
		return this.handle?.idle?.idleStopped ?? false;
	}

	/** A run of this session started (true) or settled (false). */
	setRunning(running: boolean): void {
		this.running = running;
		this.holdIdleClock();
	}

	/** This session started (true) or stopped (false) waiting on a dialog; answering one is activity. */
	setWaiting(waiting: boolean): void {
		this.waiting = waiting;
		this.holdIdleClock();
		if (!waiting) this.touch();
	}

	/** A run in progress holds the idle clock, unless it waits on a dialog. */
	private holdIdleClock() {
		if (this.running && !this.waiting) this.held ??= this.handle?.idle?.hold();
		else {
			this.held?.();
			this.held = undefined;
		}
	}

	/**
	 * A root whose new Sandbox could not be set up (build, Contract, copy…) does not open: Pi is asked to shut down
	 * (a no-op in print mode, where prompts are refused instead) and the launcher, told through
	 * `PI_SBX_FAILURE_FILE`, shows the cause again after Pi's screen is gone and exits non-zero.
	 */
	private endSession(ctx: ExtensionContext, error: unknown) {
		const message = `pi-sbx · the session does not open: ${error instanceof Error ? error.message : String(error)}`;
		this.setupFailed = true;
		setupLog(ctx)(message, "error");
		if (process.env.PI_SBX_FAILURE_FILE) writeFileSync(process.env.PI_SBX_FAILURE_FILE, `${message}\n`);
		ctx.shutdown();
	}

	/** Resolves the session's profile, then reattaches the Sandbox recorded in the session or creates (and records) a new one. */
	private async open(ctx: ExtensionContext): Promise<SandboxHandle> {
		const record = sandboxRecord(ctx.sessionManager.getEntries());
		// The recorded Sandbox to keep; `--recreate` leaves it for `pi-sbx prune`.
		const kept = this.request.recreate ? undefined : record;
		const explicit = this.request.profile !== undefined || this.request.adapter !== undefined;
		// Without flags a resume keeps its recorded profile; an old record (no profile) keeps its adapter.
		const request = kept && !explicit ? { profile: kept.profile, adapter: kept.profile === undefined ? kept.adapter : undefined } : this.request;
		let profile;
		try {
			profile = resolveProfile(ctx.cwd, request, this.adapters);
		} catch (error) {
			if (request === this.request) throw error;
			throw new Error(`${(error as Error).message} (resuming this session's Sandbox; choose another with -P <profile> --recreate)`, { cause: error });
		}
		const { adapterName, adapter } = profile;
		// Compared by (adapter, profile), never by Environment key: editing a Dockerfile keeps the Sandbox.
		if (kept && (kept.adapter !== adapterName || kept.profile !== profile.name)) {
			const was = kept.profile === undefined ? `adapter ${kept.adapter}` : `profile "${kept.profile}" (adapter ${kept.adapter})`;
			throw new Error(`this session's Sandbox is ${was}: resume without -P/--adapter to keep it, or add --recreate to replace it with a new Sandbox, losing its state`);
		}
		this.adapterName = adapterName;
		this.profile = profile.name;
		this.resolved = profile;
		this.setStatus(ctx, "starting");
		await requireAdapterConsent(ctx, profile);
		const log = setupLog(ctx);
		for (const warning of profile.warnings ?? []) log(`pi-sbx · ${warning}`, "warning");
		log(`pi-sbx · github: ${githubCredentialStatus(ctx.cwd)}`);
		const handle = { adapterName, profile: profile.name, adapter, idleStopMinutes: profile.idleStopMinutes };
		if (kept && (await reattach(adapter, kept.sandboxId, log))) {
			return { ...handle, id: kept.sandboxId, optionalClis: kept.optionalClis ?? [] };
		}
		const checkout = checkoutSource(ctx.cwd, profile);
		await requireLambdaMicrovmSizeConsent(ctx, profile);
		await requireCarryConsent(ctx, profile.carry);
		// Alongside the image build and the copy, never failing them.
		const behind = behindUpstreamNotice(ctx.cwd);
		const { id, optionalClis } = await openSandbox(profile, log, checkout);
		const lost = record && lostStateNotice(record, kept ? "could not be reattached" : "was replaced with --recreate");
		this.notice = [this.notice, lost, await behind].filter(Boolean).join("\n\n") || undefined;
		this.appendEntry?.(RECORD_TYPE, { adapter: adapterName, profile: profile.name, sandboxId: id, optionalClis } satisfies SandboxRecord);
		return { ...handle, id, optionalClis };
	}

	/** A child of a sandbox-mode root never creates a Sandbox: it uses the root's (from this process, else from its session file) or none. */
	private parentSandbox(ctx: ExtensionContext, parentId: string): SandboxHandle {
		const sandbox = sessions.get(parentId);
		if (sandbox) return sandbox;
		// Children are stored at `<parent file without .jsonl>/tasks/<child>.jsonl` (ADR-0002).
		const childFile = ctx.sessionManager.getSessionFile();
		const record = childFile && sandboxRecordInFile(`${dirname(dirname(childFile))}.jsonl`, parentId);
		const adapter = record ? this.adapters[record.adapter] : undefined;
		if (!record || !adapter) throw new Error(`parent session ${parentId} has no Sandbox in this process or its session file`);
		return { adapterName: record.adapter, profile: record.profile, adapter, id: record.sandboxId, optionalClis: record.optionalClis ?? [] };
	}

	/** Queries the Sandbox's Cost estimate now and every COST_REFRESH_MS, best-effort, until `stop` or a refusal. */
	private watchCost(ctx: ExtensionContext) {
		if (!this.sandbox?.adapter.costEstimate) return;
		const { adapter, id } = this.sandbox;
		// Straight to the adapter: the provider's figures need no running Sandbox, so an idle-stopped one stays stopped.
		const refresh = () =>
			adapter.costEstimate!(id).then(
				(usd) => this.showCost(ctx, usd === undefined ? undefined : formatCost(usd)),
				(error) => {
					// Any other failure keeps the last figure.
					if ((error as { code?: string } | undefined)?.code !== CostEstimateNotPermittedError.CODE || !this.costTimer) return;
					this.showCost(ctx, `cost: needs ${(error as CostEstimateNotPermittedError).permission}`);
					this.unwatchCost();
					setupLog(ctx)(`pi-sbx · Cost estimate unavailable: ${(error as Error).message}`, "warning");
				},
			);
		this.costTimer = setInterval(refresh, COST_REFRESH_MS);
		this.costTimer.unref?.();
		void refresh();
	}

	private showCost(ctx: ExtensionContext, segment: string | undefined) {
		// A query that settles after shutdown shows nothing.
		if (!this.costTimer) return;
		this.cost = segment;
		this.setStatus(ctx, this.status);
	}

	private unwatchCost() {
		clearInterval(this.costTimer);
		this.costTimer = undefined;
	}

	/** The notice for the agent's next run, given once. */
	takeNotice(): string | undefined {
		const notice = this.notice;
		this.notice = undefined;
		return notice;
	}

	/** On the holder's end (see `owned`) the Sandbox is stopped and kept; a child that borrows it leaves it alone. */
	async stop(
		ctx: ExtensionContext,
		warn: (message: string) => void = (message) => void process.stderr.write(`${message}\n`),
		/** For a Sandboxed subagent's, whose end never waits without limit: `ms` for each step, cut short by `hurry`. */
		limit?: { ms: number; hurry: AbortSignal },
	): Promise<void> {
		sessions.delete(ctx.sessionManager.getSessionId());
		this.detach();
		this.unwatchCost();
		const sandbox = this.sandbox;
		this.sandbox = undefined;
		this.failure = new Error("the session has shut down");
		if (!this.owned || !sandbox) return;
		// Another `pi` may hold it now (the same session resumed elsewhere): only this one's hold ends.
		this.updateRegistry(ctx, sandbox, false, (entry) => entry.pid === process.pid && delete entry.pid);
		const idle = sandbox.idle?.close() ?? Promise.resolve(false);
		try {
			// Already stopped for inactivity.
			if (await (limit ? within(limit.ms, idle, limit.hurry) : idle)) return;
		} catch {
			// An idle stop or a resume still under way: a resume would leave it running, so stop it again once over.
			void idle.then(async () => {
				if (readEntry(sandbox.adapterName, sandbox.id)?.pid === undefined) await sandbox.adapter.stop(sandbox.id);
			}).catch((error) => warn(`pi-sbx: could not stop Sandbox ${sandbox.id}: ${error instanceof Error ? error.message : error}`));
		}
		try {
			const stopping = sandbox.adapter.stop(sandbox.id);
			await (limit ? within(limit.ms, stopping) : stopping);
		} catch (error) {
			warn(`pi-sbx: could not stop Sandbox ${sandbox.id}: ${error instanceof Error ? error.message : error}`);
		}
	}

	/** Runs `operation` against the Sandbox; any failure other than an abort means the Sandbox is unreachable. */
	async run<T>(
		ctx: ExtensionContext,
		operation: (adapter: SandboxAdapter, id: string) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const sandbox = this.handle;
		if (!sandbox) throw new SandboxUnreachableError(this.adapterName, this.lookup ? new Error("no Sandbox is open for this agent") : this.failure);
		const { id } = sandbox;
		// An operation is activity while it runs (a long command is never stopped), and reaches only a running Sandbox.
		const release = sandbox.idle?.hold();
		try {
			await sandbox.idle?.ready();
			const result = await operation(sandbox.adapter, id);
			// A Sandbox that answers again is running again; otherwise one failure would mark it unreachable for good.
			if (this.failure) {
				this.failure = undefined;
				this.setStatus(ctx, "running");
			}
			return result;
		} catch (error) {
			if (signal?.aborted) throw error;
			let cause = error;
			let replaced = false;
			try {
				replaced = await this.replaceIfGone(ctx, sandbox, id);
			} catch (failure) {
				cause = failure;
			}
			// A Sandbox that ended is replaced; the operation is not run again (a command cut at the end may have run in part).
			if (replaced) throw new SandboxReplacedError(id, sandbox.id);
			this.fail(ctx, cause);
			throw new SandboxUnreachableError(this.adapterName, cause);
		} finally {
			release?.();
		}
	}

	/**
	 * Best-effort work: runs `operation` against the Sandbox if there is one (undefined otherwise); a failure is
	 * thrown to the caller but does not mark the Sandbox unreachable. The operation awaits `ready` before it reaches
	 * the Sandbox, which resumes an idle-stopped one: work that finds nothing to do does not wait for that.
	 */
	async attempt<T>(operation: (adapter: SandboxAdapter, id: string, ready: () => Promise<void>) => Promise<T>): Promise<T | undefined> {
		const sandbox = this.handle;
		if (!sandbox) return undefined;
		const release = sandbox.idle?.hold();
		try {
			return await operation(sandbox.adapter, sandbox.id, async () => sandbox.idle?.ready());
		} finally {
			release?.();
		}
	}

	private fail(ctx: ExtensionContext, error: unknown) {
		this.failure = error;
		this.setStatus(ctx, "unreachable");
	}

	private setStatus(ctx: ExtensionContext, status: SandboxStatus) {
		this.status = status;
		// The adapter in parentheses, bare when it repeats the profile's name or there is none yet.
		const { profile, adapterName } = this;
		const who = profile && profile !== adapterName ? `${profile} (${adapterName})` : adapterName;
		ctx.ui.setStatus(STATUS_KEY, ["sbx", who, status, this.cost].filter(Boolean).join(" · "));
	}
}
