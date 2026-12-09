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

/** Runs `dialogs` once the UI's earlier dialogs are done. */
export function serialized<T>(ui: ExtensionUIContext, dialogs: () => Promise<T>): Promise<T> {
	const next = (dialogQueues.get(ui) ?? Promise.resolve()).then(dialogs);
	dialogQueues.set(ui, next.catch(() => {}));
	return next;
}

/** Who is asking, as the dialog names it. */
export const requester = (ctx: ExtensionContext) => (parentSessionId(ctx) === undefined ? "The agent" : "A subagent");
