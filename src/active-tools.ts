// The tools a sandbox-mode session offers the model: the remote built-ins, this extension's own tools, and an
// allowlist of tools from other extensions that touch neither the code nor the host's resources (disk, local network,
// credentials). Everything else stays inactive.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const REMOTE_BUILTINS = ["bash", "read", "write", "edit", "ls", "find", "grep"];

/**
 * Tools of other extensions that stay active. `tool_search` is deliberately absent: it activates tools outside this
 * list. `codemode` scripts can call `codemode`/`deferred` tools whether active or not, so the calls they make outside
 * this list are refused (`guardToolCalls`), except to the namespaces the user lists (ADR-0015).
 */
export const ALLOWLIST = [
	"codemode",
	// pi-web-access: web search, reading stored search results, source checking. Not `fetch_content`: it reads host
	// files (local video), reaches the host's localhost/LAN, uses host auth profiles and clones repos onto host disk;
	// the agent fetches pages with curl inside the Sandbox instead.
	"web_search",
	"get_search_content",
	"source_check",
	"web_enable",
	// @tintinweb/pi-tasks
	"TaskCreate",
	"TaskExecute",
	"TaskGet",
	"TaskList",
	"TaskOutput",
	"TaskStop",
	"TaskUpdate",
	// @gotgenes/pi-subagents (ask_parent/notify_parent are the tools a child gets)
	"subagent",
	"get_subagent_result",
	"steer_subagent",
	"ask_parent",
	"notify_parent",
];

/** The names of the tools a sandbox-mode session may run: remote built-ins, our own tools and the allowlist. */
export function allowedTools(pi: ExtensionAPI) {
	const all = pi.getAllTools();
	// Our tools share the source of the bash override registered by this extension.
	const ownSource = all.find((t) => t.name === "bash")?.sourceInfo.path;
	return new Set([...REMOTE_BUILTINS, ...ALLOWLIST, ...all.filter((t) => t.sourceInfo.path === ownSource).map((t) => t.name)]);
}

export function applyActiveTools(pi: ExtensionAPI, ctx: ExtensionContext) {
	const all = pi.getAllTools();
	const allowed = allowedTools(pi);
	// A subagent child already has its agent type's tool list; only narrow it, never widen (e.g. Explore has no write).
	const candidates = ctx.sessionManager.getHeader()?.parentSession ? pi.getActiveTools() : all.map((t) => t.name);
	pi.setActiveTools(candidates.filter((name) => allowed.has(name)));
}
