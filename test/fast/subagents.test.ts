// Subagent children (pi-subagents, in the same process) work in the root session's Sandbox (ADR-0002).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type FauxResponseStep, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type ExtensionContext, getReadmePath } from "@earendil-works/pi-coding-agent";
import { RECORD_TYPE } from "../../src/lifecycle.ts";
import { SandboxConnection } from "../../src/sandbox.ts";
import { installDouble, installedDoublePath } from "../helpers/installed-double.ts";
import { skillsHome, writeSkill } from "../helpers/skills.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { createTempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

const subagentsPath = fileURLToPath(new URL("../../node_modules/@gotgenes/pi-subagents", import.meta.url));

async function withSubagents(
	adapter: ReturnType<typeof createTempDirAdapter>,
	body: (h: Seam1) => Promise<void>,
	env: Record<string, string> = {},
) {
	installDouble(adapter);
	const h = await startSeam1({
		extensions: [],
		installed: [installedDoublePath, subagentsPath],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", ...env },
	});
	try {
		await body(h);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
}

type ToolResult = { text: string; isError: boolean };
const textOf = (content: string | { type: string; text?: string }[]) =>
	typeof content === "string" ? content : content.map((c) => c.text ?? "").join("");

/**
 * Scripts the parent to spawn one subagent per entry of `children`, all in one message, and each child to run
 * its bash commands in order. Returns each child's bash results. Only `background` children run in parallel
 * (pi-subagents runs foreground calls one at a time); the parent then waits for all of them.
 */
async function runChildren(h: Seam1, children: Record<string, string[]>, { background = false } = {}) {
	const results: Record<string, ToolResult[]> = Object.fromEntries(Object.keys(children).map((n) => [n, []]));
	const step: FauxResponseStep = (context) => {
		const first = context.messages.find((m) => m.role === "user");
		const prompt = first ? textOf(first.content) : "";
		const name = Object.keys(children).find((n) => prompt.includes(`task:${n}`));
		const toolResults = context.messages.filter((m) => m.role === "toolResult");
		if (name === undefined) {
			if (background && toolResults.length === Object.keys(children).length) {
				const waits = toolResults.map((r) => {
					const id = /Agent ID: (\S+)/.exec(textOf(r.content))?.[1];
					return fauxToolCall("get_subagent_result", { agent_id: id!, wait: true });
				});
				return fauxAssistantMessage(waits, { stopReason: "toolUse" });
			}
			if (toolResults.length > 0) return fauxAssistantMessage(fauxText("parent done"));
			const spawns = Object.keys(children).map((n) =>
				fauxToolCall("subagent", {
					prompt: `task:${n}`,
					description: `child ${n}`,
					subagent_type: "general-purpose",
					run_in_background: background,
				}),
			);
			return fauxAssistantMessage(spawns, { stopReason: "toolUse" });
		}
		const last = toolResults.at(-1);
		if (last?.role === "toolResult") results[name]!.push({ text: textOf(last.content), isError: last.isError });
		const command = children[name]![toolResults.length];
		if (command === undefined) return fauxAssistantMessage(fauxText(`${name} done`));
		return fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
	};
	const steps = (background ? 3 : 2) + Object.values(children).reduce((n, commands) => n + commands.length + 1, 0);
	h.faux.setResponses(Array(steps).fill(step));
	await h.session.prompt("go");
	assert.equal(h.faux.getPendingResponseCount(), 0, "every scripted step was consumed");
	return results;
}

test("a subagent's tools run in the parent session's Sandbox", async () => {
	const adapter = createTempDirAdapter();
	await withSubagents(adapter, async (h) => {
		const results = await runChildren(h, { A: ["echo child > from-child; pwd"] });
		assert.deepEqual(results.A!.map((r) => r.isError), [false]);
		const sandboxes = await adapter.list();
		assert.equal(sandboxes.length, 1, "the child reused the parent's Sandbox instead of creating one");
		assert.equal(sandboxes[0]!.state, "running", "a finished child does not stop the root's Sandbox");
		assert.equal(readFileSync(adapter.hostPath(sandboxes[0]!.id, "/workspace/from-child"), "utf8"), "child\n");
		assert.equal(existsSync(join(h.cwd, "from-child")), false, "nothing written on the host cwd");
		assert.deepEqual(adapter.kept, [sandboxes[0]!.id], "only the root keeps the Sandbox alive, not the child");
	});
});

test("parallel subagents see each other's changes in /workspace", async () => {
	const adapter = createTempDirAdapter();
	const waitFor = (file: string) => `timeout 10 sh -c 'until [ -f ${file} ]; do sleep 0.05; done' && cat ${file}`;
	await withSubagents(adapter, async (h) => {
		const children = {
			A: ["echo from-a > a.tmp && mv a.tmp a.txt", waitFor("b.txt")],
			B: ["echo from-b > b.tmp && mv b.tmp b.txt", waitFor("a.txt")],
		};
		const results = await runChildren(h, children, { background: true });
		assert.match(results.A![1]!.text, /from-b/);
		assert.match(results.B![1]!.text, /from-a/);
		assert.equal((await adapter.list()).length, 1);
	});
});

test("a subagent reads the skills and Pi's docs the root copied into the Sandbox, without sending them again", async () => {
	// Its own name: mirrors are remembered per adapter and Sandbox id, and earlier tests here also created sbx-1.
	const adapter = createTempDirAdapter("double-mirror");
	const { home, skills } = skillsHome();
	const skill = writeSkill(skills, "plain");
	const sends: string[] = [];
	const send = adapter.send.bind(adapter);
	adapter.send = (id, tar, destination) => (sends.push(destination), send(id, tar, destination));
	await withSubagents(
		adapter,
		async (h) => {
			const results = await runChildren(h, { A: [`cat ${join(skill, "SKILL.md")}`, `head -c 100 ${getReadmePath()}`] });
			assert.match(results.A![0]!.text, /# plain/);
			assert.match(results.A![1]!.text, /pi.dev/);
			assert.deepEqual(sends, ["/"], "only the root sent the skill and the docs");
		},
		{ HOME: home },
	);
});

/** As if the child ran where the root's registry entry is not visible (e.g. another process). */
function hideRootFromRegistry(h: Seam1) {
	const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:sessions")] as Map<string, unknown>;
	assert.ok(registry.delete(h.session.sessionManager.getSessionId()), "the root published its Sandbox");
}

test("a subagent outside the root's registry finds the Sandbox in the parent's session file", async () => {
	const adapter = createTempDirAdapter();
	await withSubagents(adapter, async (h) => {
		hideRootFromRegistry(h);
		const results = await runChildren(h, { A: ["echo child > from-child"] });
		assert.equal(results.A![0]!.isError, false, results.A![0]!.text);
		const sandboxes = await adapter.list();
		assert.equal(sandboxes.length, 1);
		assert.ok(existsSync(adapter.hostPath(sandboxes[0]!.id, "/workspace/from-child")));
	});
});

test("a subagent that cannot resolve the parent's Sandbox refuses to run and never runs on the host", async () => {
	const adapter = createTempDirAdapter();
	await withSubagents(adapter, async (h) => {
		hideRootFromRegistry(h);
		// The parent's session file then names a Sandbox of an adapter this process does not have.
		h.session.sessionManager.appendCustomEntry(RECORD_TYPE, { adapter: "elsewhere", sandboxId: "x" });
		const results = await runChildren(h, { A: ["echo host > marker"] });
		assert.equal(results.A![0]!.isError, true);
		assert.match(results.A![0]!.text, /Sandbox unreachable.*parent session.*Nothing was run on the host/s);
		assert.equal(existsSync(join(h.cwd, "marker")), false, "nothing ran on the host");
		const sandboxes = await adapter.list();
		assert.equal(sandboxes.length, 1, "the child did not create a Sandbox of its own");
		assert.equal(existsSync(adapter.hostPath(sandboxes[0]!.id, "/workspace/marker")), false);
	});
});

test("a session forked from another (parentSession is a file path) is a root and gets its own Sandbox", async () => {
	const adapter = createTempDirAdapter();
	process.env.PI_SBX_CONFIG_DIR = tempDir("config"); // the root registers its Sandbox there
	const ctx = {
		// Outside this repository, whose own .pi-sbx/config.json names adapters the test does not provide.
		cwd: tempDir("forked"),
		sessionManager: {
			getHeader: () => ({ parentSession: "/sessions/previous.jsonl" }),
			getSessionId: () => "forked",
			getSessionFile: () => undefined,
			getEntries: () => [],
		},
		ui: { setStatus: () => {} },
	} as unknown as ExtensionContext;
	await new SandboxConnection({ adapter: "double" }, { double: adapter }).start(ctx);
	assert.equal((await adapter.list()).length, 1);
});

test("a subagent that finds the root's Sandbox in its session file shows the root's profile", async () => {
	const adapter = createTempDirAdapter();
	const dir = tempDir("sessions");
	const record = { type: "custom", customType: RECORD_TYPE, data: { adapter: "double", profile: "tools", sandboxId: "sbx-1" } };
	writeFileSync(join(dir, "root.jsonl"), `${JSON.stringify({ type: "session", id: "root-id" })}\n${JSON.stringify(record)}\n`);
	mkdirSync(join(dir, "root/tasks"), { recursive: true });
	const statuses: string[] = [];
	const ctx = {
		sessionManager: {
			getHeader: () => ({ parentSession: "root-id" }),
			getSessionId: () => "child-id",
			getSessionFile: () => join(dir, "root/tasks/child.jsonl"),
		},
		ui: { setStatus: (_key: string, text: string) => statuses.push(text) },
	} as unknown as ExtensionContext;
	const connection = new SandboxConnection({}, { double: adapter });
	await connection.start(ctx);
	assert.equal(statuses.at(-1), "sbx · tools (double) · running");
	await connection.stop(ctx);
});
