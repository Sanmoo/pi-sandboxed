// A sandbox-mode session opened without PI_SBX (e.g. `pi --session <file>`): its file and shell tools stay,
// but refuse to run, so nothing meant for the Sandbox ever runs on the host. Ordinary sessions are untouched.
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sandboxRecord } from "./lifecycle.ts";

const BUILTINS = [
	createBashToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	createEditToolDefinition,
	createLsToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
];

function refusal(ctx: ExtensionContext): string {
	const file = ctx.sessionManager.getSessionFile();
	return (
		"This session works in a Sandbox, but it was opened without pi-sbx, so its tools are disabled. " +
		`Nothing was run on the host. Quit and reopen it with \`pi-sbx --session ${file ?? "<session file>"}\`.`
	);
}

export function refuseOutsideSandboxMode(pi: ExtensionAPI) {
	let refusing = false;
	pi.on("session_start", (_event, ctx) => {
		refusing = sandboxRecord(ctx.sessionManager.getEntries()) !== undefined;
		if (!refusing) return;
		for (const create of BUILTINS) {
			pi.registerTool({
				...(create(ctx.cwd) as ReturnType<typeof createReadToolDefinition>),
				async execute(_id, _params, _signal, _onUpdate, ctx) {
					throw new Error(refusal(ctx));
				},
			});
		}
	});
	pi.on("user_bash", (_event, ctx) =>
		refusing ? { result: { output: refusal(ctx), exitCode: 1, cancelled: false, truncated: false } } : undefined,
	);
}
