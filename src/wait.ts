// Waits that end without the work: on a signal, or after a while.

/** `start`'s result, or a rejection as soon as `signal` aborts, whatever `start` does then. */
export async function unlessAborted<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
	if (!signal) return start();
	signal.throwIfAborted();
	let abort!: () => void;
	const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", (abort = () => reject(signal.reason)), { once: true }));
	try {
		return await Promise.race([start(), aborted]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

/** `work`'s outcome, or a rejection after `ms`, or as soon as `hurry` aborts; `work` goes on. */
export function within<T>(ms: number, work: Promise<T>, hurry?: AbortSignal): Promise<T> {
	const late = new AbortController();
	const timer = setTimeout(() => late.abort(new Error(`no answer in ${ms / 1000}s`)), ms);
	work.catch(() => {}); // Nothing is left unhandled when `hurry` has already aborted.
	const signal = hurry ? AbortSignal.any([late.signal, hurry]) : late.signal;
	return unlessAborted(signal, () => work).finally(() => clearTimeout(timer));
}
