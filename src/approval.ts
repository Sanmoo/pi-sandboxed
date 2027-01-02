// The user's approval of what the agent asks to do outside the Sandbox (ADR-0002): requests from the root session and
// its subagents are shown in the root session's UI, one dialog at a time, and refused when no such UI exists.
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { parentSessionId } from "./sandbox.ts";

/** The UI of each live root session in this process, keyed by session id: children's requests are approved there. */
const rootUis = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:root-ui")] ??= new Map()) as Map<
	string,
	ExtensionUIContext
>;
/** Pending dialogs per UI, so parallel subagents ask one at a time. */
const dialogQueues = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:dialog-queue")] ??=
	new WeakMap()) as WeakMap<object, Promise<unknown>>;

/** Publishes a root session's UI for its children's requests while the session lives. */
export function registerRootUi(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (parentSessionId(ctx) === undefined && ctx.hasUI) rootUis.set(ctx.sessionManager.getSessionId(), ctx.ui);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		rootUis.delete(ctx.sessionManager.getSessionId());
	});
}

/** The UI that approves this session's requests: its root's; undefined when there is none (never auto-approve). */
export function approvalUi(ctx: ExtensionContext): ExtensionUIContext | undefined {
	const parent = parentSessionId(ctx);
	if (parent !== undefined) return rootUis.get(parent);
	return ctx.hasUI ? ctx.ui : undefined;
}

/** Told when a session starts or stops waiting on a dialog in another's UI, which Pi reports to that one only. */
export const dialogWaits = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:dialog-waits")] ??= new Map()) as Map<
	string,
	(waiting: boolean) => void
>;

/** Runs `dialogs` once the UI's earlier dialogs are done; `asking` is the session that waits for them. */
export function serialized<T>(ui: ExtensionUIContext, dialogs: () => Promise<T>, asking?: ExtensionContext): Promise<T> {
	const waits = asking && dialogWaits.get(asking.sessionManager.getSessionId());
	waits?.(true);
	const next = (dialogQueues.get(ui) ?? Promise.resolve()).then(dialogs);
	dialogQueues.set(ui, next.catch(() => {}));
	return waits ? next.finally(() => waits(false)) : next;
}

/** Who is asking, as the dialog names it. */
export const requester = (ctx: ExtensionContext) => (parentSessionId(ctx) === undefined ? "The agent" : "A subagent");

/** The options every approval dialog offers (some add their own between them). */
export const APPROVE = "Approve";
export const DECLINE = "Decline";

/** `\xNN` up to 0xff, else `\uNNNN`. */
export const escapeChar = (c: string) => {
	const code = c.charCodeAt(0);
	return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
};

/** Escapes DEL, C1 (so ANSI sequences) and bidi controls, so nothing in a dialog hides text or passes for something else (ADR-0013). */
export const escapeHidden = (text: string) => text.replace(/[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, escapeChar);
