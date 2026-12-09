// Host commands (#93, ADR-0013): the agent asks to run one shell command on the host, outside the Sandbox, and it
// runs only once the user approves that single call in the root session's UI (ADR-0002). Never auto-approved.
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { approvalUi, requester, serialized } from "./approval.ts";
import { WORKSPACE } from "./sandbox.ts";

const APPROVE = "Approve";
const EDIT = "Edit command";
const DECLINE = "Decline";

const ESCAPES: Record<string, string> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
/**
 * The command as the dialog shows it: backslashes, control characters (C0, DEL, C1, so ANSI sequences too) and
 * bidi controls escaped, so nothing can hide part of the command or pass for something else.
 */
export const escapeCommand = (command: string) =>
	command.replace(/[\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => {
		const code = c.charCodeAt(0);
		return ESCAPES[c] ?? (code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`);
	});

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

export function registerHostBash(pi: ExtensionAPI) {
	const builtin = createBashToolDefinition(".");
	pi.registerTool({
		name: "host_bash",
		label: "Host bash",
		description:
			"Ask the user to run one bash command on their computer (the host), outside the Sandbox, for what the " +
			"Sandbox cannot do (e.g. its scoped credentials get HTTP 403). The user sees the command and your reason, " +
			"and approves, edits or declines it. It runs in the directory where the user opened Pi, with the host's " +
			`environment; that checkout is not ${WORKSPACE}: uncommitted Sandbox changes do not exist there. Returns stdout, ` +
			"stderr and the exit code, and the command that ran if the user edited it. Ask only when needed: every call needs approval.",
		promptSnippet: "Ask the user to approve running one bash command on the host, outside the Sandbox",
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to run on the host (shown to the user)" }),
			reason: Type.String({ description: "Why it must run on the host (shown to the user)" }),
			timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const ui = approvalUi(ctx);
			if (!ui) {
				throw new Error(
					"No user can approve this Host command (the user's session has no UI), so nothing ran on the host. " +
						"Ask the user to run it themselves.",
				);
			}
			const command = await serialized(ui, async () => {
				if (signal?.aborted) return undefined;
				const choice = await ui.select(
					`${requester(ctx)} asks to run a command on your computer (the host), in ${ctx.cwd}.\n` +
						`Reason: ${params.reason}\nCommand (escaped):\n${escapeCommand(params.command)}`,
					[APPROVE, EDIT, DECLINE],
					{ signal },
				);
				if (choice === APPROVE) return params.command;
				if (choice === EDIT) return (await ui.input("Command to run on the host", params.command, { signal })) || undefined;
				return undefined;
			});
			if (signal?.aborted) throw new Error("The run was aborted; nothing ran on the host.");
			if (!command?.trim()) return text("The user declined the Host command; nothing ran on the host.");
			// Pi's own bash with local operations: its timeout, truncation, streaming and abort, rooted at the host cwd.
			const run = () => builtin.execute(toolCallId, { command, timeout: params.timeout }, signal, onUpdate, ctx);
			if (command === params.command) return run();
			const edited = `The user edited the command; this ran instead:\n${command}\n\n`;
			try {
				const result = await run();
				return { ...result, content: [{ type: "text" as const, text: edited }, ...result.content] };
			} catch (error) {
				throw new Error(edited + (error instanceof Error ? error.message : String(error)));
			}
		},
	});
}
