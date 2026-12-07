// Idle stop: the root session's Sandbox is stopped after `idleStopMinutes` without session activity, and resumed
// on the next use. One IdleStop per root Sandbox, shared with its in-process children through the session map.

export interface IdleStopHooks {
	/** Stops the Sandbox; false when it could not (it is then still treated as running). */
	stop(): Promise<boolean>;
	/** Starts the stopped Sandbox again; throws when it cannot. */
	resume(): Promise<void>;
}

export class IdleStop {
	/** Sessions with a run in progress that is not waiting on a dialog, plus Sandbox operations in flight. */
	private busy = 0;
	private timer?: NodeJS.Timeout;
	private stopped = false;
	private closed = false;
	/** Stops and resumes, one at a time. */
	private queue: Promise<unknown> = Promise.resolve();
	private readonly ms: number;
	private readonly hooks: IdleStopHooks;

	constructor(minutes: number, hooks: IdleStopHooks) {
		this.ms = minutes * 60_000;
		this.hooks = hooks;
		this.arm();
	}

	/** Session activity: restarts the clock and starts resuming an idle-stopped Sandbox right away. */
	touch(): void {
		this.arm();
		// A failed resume is reported by the hook; the next operation tries again and refuses.
		this.ready().catch(() => {});
	}

	/** Holds the clock until the returned function is called (once). */
	hold(): () => void {
		this.busy++;
		this.arm();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.busy--;
			this.arm();
		};
	}

	/** Resolves once the Sandbox is running, resuming it if it is idle-stopped. */
	ready(): Promise<void> {
		return this.serialize(async () => {
			if (!this.stopped || this.closed) return;
			await this.hooks.resume();
			this.stopped = false;
			// The clock restarts from the resume, not from the activity that asked for it.
			this.arm();
		});
	}

	/** Whether the Sandbox is idle-stopped now. */
	get idleStopped(): boolean {
		return this.stopped;
	}

	/** Ends the clock; resolves whether the Sandbox is idle-stopped. */
	async close(): Promise<boolean> {
		this.closed = true;
		clearTimeout(this.timer);
		await this.queue;
		return this.stopped;
	}

	private arm() {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.busy > 0 || this.closed) return;
		this.timer = setTimeout(() => void this.serialize(() => this.idle()), this.ms);
		this.timer.unref?.();
	}

	private async idle() {
		if (this.stopped || this.closed || this.busy > 0) return;
		this.stopped = await this.hooks.stop();
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation);
		this.queue = result.catch(() => {});
		return result;
	}
}
