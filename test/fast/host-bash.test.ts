// Host commands: the agent asks to run one command on the host, and it runs only once the user approves it (#93).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/index.ts";
import { installDouble, installedDoublePath } from "../helpers/installed-double.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";

const sandboxEnv = { PI_SBX: "1", PI_SBX_ADAPTER: "double" };
const subagentsPath = fileURLToPath(new URL("../../node_modules/@gotgenes/pi-subagents", import.meta.url));

async function withSandbox(
	body: (h: Seam1, adapter: TempDirAdapter, sandboxId: string) => Promise<void>,
	options: { ui?: boolean; env?: Record<string, string> } = {},
) {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], ui: options.ui, env: { ...sandboxEnv, ...options.env } });
	try {
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		await body(h, adapter, sandbox.id);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
		assert.deepEqual(h.ui.answers, [], "every scripted answer was used");
	} finally {
		await h.dispose();
	}
}

test("an approved Host command runs in the host cwd, not the Sandbox, and returns its output", async () => {
	await withSandbox(async (h, adapter, id) => {
		h.ui.answers.push("Approve");
		const r = await h.callTool("host_bash", { command: "echo out; echo err >&2; touch made.txt", reason: "edit repo settings" });
		assert.equal(r.isError, false, r.text);
		assert.match(r.text, /out/);
		assert.match(r.text, /err/);
		assert.equal(existsSync(join(h.cwd, "made.txt")), true);
		assert.equal(existsSync(adapter.hostPath(id, "/workspace/made.txt")), false);
		assert.equal(h.ui.prompts.length, 1);
		assert.match(h.ui.prompts[0]!, /edit repo settings/);
		assert.ok(h.ui.prompts[0]!.includes(h.cwd), "the dialog names the host directory");
		assert.ok(h.ui.prompts[0]!.includes("echo out; echo err >&2; touch made.txt"), "the dialog shows the full command");
	});
});

test("a Host command's non-zero exit code reaches the agent", async () => {
	await withSandbox(async (h) => {
		h.ui.answers.push("Approve");
		const r = await h.callTool("host_bash", { command: "echo failing; exit 3", reason: "r" });
		assert.equal(r.isError, true);
		assert.match(r.text, /failing/);
		assert.match(r.text, /code 3/);
	});
});

test("a declined or dismissed Host command runs nothing", async () => {
	await withSandbox(async (h) => {
		h.ui.answers.push("Decline");
		const declined = await h.callTool("host_bash", { command: "touch made.txt", reason: "r" });
		assert.match(declined.text, /declined/i);
		const dismissed = await h.callTool("host_bash", { command: "touch made.txt", reason: "r" });
		assert.match(dismissed.text, /declined/i);
		h.ui.answers.push("Edit command", "");
		const emptied = await h.callTool("host_bash", { command: "touch made.txt", reason: "r" });
		assert.match(emptied.text, /declined/i);
		assert.equal(existsSync(join(h.cwd, "made.txt")), false);
	});
});

test("the user can edit a Host command, and the agent learns what ran instead", async () => {
	await withSandbox(async (h) => {
		h.ui.answers.push("Edit command", "touch edited.txt");
		const r = await h.callTool("host_bash", { command: "touch original.txt", reason: "r" });
		assert.equal(r.isError, false, r.text);
		assert.equal(existsSync(join(h.cwd, "edited.txt")), true);
		assert.equal(existsSync(join(h.cwd, "original.txt")), false);
		assert.match(r.text, /touch edited\.txt/);
	});
});

test("the dialog shows control characters and ANSI escapes in the command escaped", async () => {
	await withSandbox(async (h) => {
		h.ui.answers.push("Decline");
		await h.callTool("host_bash", { command: "echo safe\rrm -rf x\x1b[2K\nnext", reason: "r" });
		const prompt = h.ui.prompts[0]!;
		assert.ok(prompt.includes("echo safe\\rrm -rf x\\x1b[2K\\nnext"), prompt);
		assert.equal(/[\r\x1b]/.test(prompt), false, "no raw control characters");
	});
});

test("a Host command sees the host environment of the Pi process", async () => {
	await withSandbox(
		async (h) => {
			h.ui.answers.push("Approve");
			const r = await h.callTool("host_bash", { command: 'echo "token=$PI_SBX_TEST_HOST_ONLY"', reason: "r" });
			assert.match(r.text, /token=host-secret/);
		},
		{ env: { PI_SBX_TEST_HOST_ONLY: "host-secret" } },
	);
});

test("without a user to approve, a Host command is refused and nothing runs", async () => {
	await withSandbox(
		async (h) => {
			const r = await h.callTool("host_bash", { command: "touch made.txt", reason: "r" });
			assert.equal(r.isError, true);
			assert.match(r.text, /approve/);
			assert.equal(existsSync(join(h.cwd, "made.txt")), false);
		},
		{ ui: false },
	);
});

test("aborting the run while the dialog is open runs nothing, even if the user then approves", async () => {
	await withSandbox(async (h) => {
		let answer!: (value: string) => void;
		h.ui.answers.push(new Promise<string>((resolve) => (answer = resolve)));
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("host_bash", { command: "touch made.txt", reason: "r" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("done")),
		]);
		const prompting = h.session.prompt("go");
		while (h.ui.prompts.length === 0) await new Promise((r) => setTimeout(r, 5));
		const aborting = h.session.abort();
		answer("Approve");
		await aborting;
		await prompting;
		assert.equal(existsSync(join(h.cwd, "made.txt")), false);
	});
});

test("outside sandbox mode there is no host_bash tool", async () => {
	const h = await startSeam1({ extensions: [createExtension({})], env: { PI_SBX: undefined } });
	try {
		assert.equal(h.session.getActiveToolNames().includes("host_bash"), false);
		assert.equal(h.session.getActiveToolNames().includes("bash"), true);
	} finally {
		await h.dispose();
	}
});

// --- subagent children (pi-subagents, same process) -----------------------------------------------------------

const textOf = (content: string | { type: string; text?: string }[]) =>
	typeof content === "string" ? content : content.map((c) => c.text ?? "").join("");

/** Scripts the root to spawn one `host` child, and the child to call host_bash once; returns the child's result. */
async function childCalls(h: Seam1, args: Parameters<typeof fauxToolCall>[1]) {
	let result: { text: string; isError: boolean } | undefined;
	const step: FauxResponseStep = (context) => {
		const first = context.messages.find((m) => m.role === "user");
		const isChild = first ? textOf(first.content).includes("task:host") : false;
		const last = context.messages.filter((m) => m.role === "toolResult").at(-1);
		if (!isChild) {
			if (last) return fauxAssistantMessage(fauxText("parent done"));
			return fauxAssistantMessage(
				fauxToolCall("subagent", { prompt: "task:host", description: "child", subagent_type: "host", run_in_background: false }),
				{ stopReason: "toolUse" },
			);
		}
		if (last?.role === "toolResult") {
			result = { text: textOf(last.content), isError: last.isError };
			return fauxAssistantMessage(fauxText("child done"));
		}
		return fauxAssistantMessage(fauxToolCall("host_bash", args), { stopReason: "toolUse" });
	};
	h.faux.setResponses(Array(4).fill(step));
	await h.session.prompt("go");
	if (!result) throw new Error("the child produced no tool result");
	return result;
}

async function withSubagents(body: (h: Seam1) => Promise<void>, ui = true) {
	const adapter = createTempDirAdapter();
	installDouble(adapter);
	const h = await startSeam1({ extensions: [], installed: [installedDoublePath, subagentsPath], env: sandboxEnv, ui });
	try {
		const agent = join(process.env.PI_CODING_AGENT_DIR!, "agents/host.md");
		mkdirSync(dirname(agent), { recursive: true });
		writeFileSync(agent, "---\ndescription: Runs host commands\ntools: read, bash, host_bash\n---\nYou run host commands.\n");
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
}

test("a subagent's Host command is approved in the user's session", async () => {
	await withSubagents(async (h) => {
		h.ui.answers.push("Approve");
		const r = await childCalls(h, { command: "touch made.txt", reason: "child needs it" });
		assert.equal(r.isError, false, r.text);
		assert.equal(h.ui.prompts.length, 1, "the root's UI showed the request");
		assert.match(h.ui.prompts[0]!, /subagent/i);
		assert.match(h.ui.prompts[0]!, /child needs it/);
		assert.equal(existsSync(join(h.cwd, "made.txt")), true);
	});
});

test("a subagent's Host command is refused when the user's session has no UI", async () => {
	await withSubagents(async (h) => {
		const r = await childCalls(h, { command: "touch made.txt", reason: "r" });
		assert.equal(r.isError, true);
		assert.match(r.text, /approve/);
		assert.equal(existsSync(join(h.cwd, "made.txt")), false);
	}, false);
});
