// Seam 1 harness: a real Pi session built with the SDK, offline, driven by pi-ai's faux provider (ADR-0001).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { tempDir } from "./temp.ts";

export interface UiDouble {
	statuses: Map<string, string | undefined>;
	notifications: { message: string; type?: string }[];
	/** Titles of every select/confirm/input/editor dialog opened. */
	prompts: string[];
	/** Scripted answers to select/confirm/input, in order; when empty they answer as if dismissed. A promise keeps the dialog open until it settles. */
	answers: (string | boolean | Promise<string | boolean | undefined>)[];
}

export interface Seam1Options {
	/** Extensions loaded inline (they do not reach subagent children, see ADR-0001). */
	extensions: ExtensionFactory[];
	/**
	 * Extension module paths written to the agent dir's settings.json, the way the user installs them;
	 * unlike inline ones they reach subagent children. Turns on persisted sessions and chdir into the cwd.
	 */
	installed?: string[];
	/** process.env overrides applied before the extensions load, restored on dispose. */
	env?: Record<string, string | undefined>;
	/** Give the session a UI double (default true). */
	ui?: boolean;
	/** Persist the session to a file (`sessionFile` in the result), as `pi` does. */
	persist?: boolean;
	/** Reopen this session file, like `pi --session <file>`. */
	sessionFile?: string;
	/** Files written into the session's cwd before it starts, by relative path. */
	files?: Record<string, string>;
	/** Fills the (empty) cwd before the session starts, e.g. with a git repository. */
	prepare?: (cwd: string) => void;
	/** Opens the session in this existing directory instead of a new one (e.g. the same repository again). */
	cwd?: string;
	/** Scripted UI answers already in place when the session starts (for dialogs opened on session_start). */
	answers?: (string | boolean)[];
}

export type Seam1 = Awaited<ReturnType<typeof startSeam1>>;

export async function startSeam1({ extensions, installed, env = {}, ui = true, persist, sessionFile, prepare, files = {}, cwd: givenCwd, answers = [] }: Seam1Options) {
	const networkAttempts: string[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: unknown) => {
		networkAttempts.push(String(input));
		throw new Error(`network access in Seam 1: ${String(input)}`);
	}) as typeof fetch;

	const root = tempDir("seam1");
	const agentDir = join(root, "agent");
	const cwd = givenCwd ?? join(root, "work");
	mkdirSync(cwd, { recursive: true });
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	prepare?.(cwd);
	const savedCwd = process.cwd();
	if (installed) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: installed }));
		process.chdir(cwd); // pi-subagents gives children process.cwd()
	}
	// A temp HOME keeps the user's own skills (~/.agents/skills) out of the session.
	mkdirSync(join(root, "home"), { recursive: true });
	const savedEnv = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, PI_SBX_CONFIG_DIR: join(root, "config"), PI_OFFLINE: "1", HOME: join(root, "home"), ...env })) {
		savedEnv.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}

	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: installed ? SettingsManager.create(cwd, agentDir) : SettingsManager.inMemory(),
		extensionFactories: extensions,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		sessionManager: sessionFile
			? SessionManager.open(sessionFile, undefined, cwd)
			: installed || persist
				? SessionManager.create(cwd, join(root, "sessions"))
				: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
	});

	const uiDouble: UiDouble = { statuses: new Map(), notifications: [], prompts: [], answers: [...answers] };
	let shutdowns = 0;
	const shutdownHandler = () => void shutdowns++;
	await session.bindExtensions(ui ? { uiContext: createUiContext(uiDouble), mode: "tui", shutdownHandler } : { shutdownHandler });

	return {
		session,
		faux,
		cwd,
		sessionFile: session.sessionManager.getSessionFile(),
		ui: uiDouble,
		networkAttempts,
		/** How many times an extension asked Pi to shut down (`ctx.shutdown()`). */
		shutdowns: () => shutdowns,
		/** Runs `command` as the user's `!command`; rejects when the extension's operations fail. */
		async userBash(command: string) {
			const handled = await session.extensionRunner.emitUserBash({ type: "user_bash", command, excludeFromContext: false, cwd });
			return session.executeBash(command, undefined, { operations: handled?.operations });
		},
		/** Scripts one model tool call, prompts, and returns the tool result the model received. */
		async callTool(name: string, args: Parameters<typeof fauxToolCall>[1]) {
			let result: { text: string; isError: boolean } | undefined;
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
				((context) => {
					// Messages steered in by an extension may follow the tool result.
					const last = context.messages.findLast((m) => m.role === "toolResult");
					if (last) {
						const text = last.content.map((c) => (c.type === "text" ? c.text : "")).join("");
						result = { text, isError: last.isError };
					}
					return fauxAssistantMessage(fauxText("done"));
				}) satisfies FauxResponseStep,
			]);
			await session.prompt(`call ${name}`);
			if (!result) throw new Error(`no tool result for ${name}`);
			return result;
		},
		async dispose() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			process.chdir(savedCwd);
			globalThis.fetch = realFetch;
			for (const [k, v] of savedEnv) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		},
	};
}

// Pi spreads the UI context, so every method must be an own property of a plain object (ADR-0001).
function createUiContext(ui: UiDouble) {
	return {
		select: async (title: string) => (ui.prompts.push(title), ui.answers.shift()),
		confirm: async (title: string) => (ui.prompts.push(title), (await ui.answers.shift()) === true),
		input: async (title: string) => (ui.prompts.push(title), ui.answers.shift()),
		editor: async (title: string) => void ui.prompts.push(title),
		notify: (message: string, type?: string) => ui.notifications.push({ message, type }),
		setStatus: (key: string, text: string | undefined) => ui.statuses.set(key, text),
		setWidget: () => {},
		setTitle: () => {},
		onTerminalInput: () => () => {},
		theme: { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (t: string) => t },
	} as never;
}
