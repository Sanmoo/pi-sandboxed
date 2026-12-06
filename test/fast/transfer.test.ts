// File transfer between the host and the Sandbox, always under the user's approval (#16, ADR-0002).
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
	options: { ui?: boolean } = {},
) {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({ extensions: [createExtension({ double: adapter })], env: sandboxEnv, ...options });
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

function put(path: string, content: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

test("an upload request shows its reason and, once approved, copies the host file into the Sandbox", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "data.csv"), "a,b\n");
		h.ui.answers.push("Approve");
		const r = await h.callTool("request_upload", { path: "data.csv", reason: "need the dataset" });
		assert.equal(r.isError, false, r.text);
		assert.equal(h.ui.prompts.length, 1);
		assert.match(h.ui.prompts[0]!, /need the dataset/);
		assert.match(h.ui.prompts[0]!, new RegExp(join(h.cwd, "data.csv")));
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/data.csv"), "utf8"), "a,b\n");
		assert.match(r.text, /\/workspace\/data\.csv/);
	});
});

test("an upload request can carry a directory into a chosen Sandbox directory", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "fixtures/one.txt"), "1");
		put(join(h.cwd, "fixtures/sub/two.txt"), "2");
		h.ui.answers.push("Approve");
		const r = await h.callTool("request_upload", { path: "fixtures", reason: "tests", destination: "inputs" });
		assert.equal(r.isError, false, r.text);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/inputs/fixtures/sub/two.txt"), "utf8"), "2");
	});
});

test("names that start with a dash, like Pi's session directories, transfer both ways", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "--home-user-repo--/s.jsonl"), "{}");
		h.ui.answers.push("Approve");
		const up = await h.callTool("request_upload", { path: "--home-user-repo--", reason: "sessions" });
		assert.equal(up.isError, false, up.text);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/--home-user-repo--/s.jsonl"), "utf8"), "{}");

		put(adapter.hostPath(id, "/workspace/-report.md"), "# done\n");
		h.ui.answers.push("Approve");
		const down = await h.callTool("offer_download", { path: "-report.md", reason: "report" });
		assert.equal(down.isError, false, down.text);
		assert.equal(readFileSync(join(h.cwd, "-report.md"), "utf8"), "# done\n");
	});
});

test("the user can change the path of an upload, and only that path is copied", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "secrets.env"), "TOKEN=x");
		put(join(h.cwd, "public.env"), "A=1");
		h.ui.answers.push("Change path", "public.env");
		const r = await h.callTool("request_upload", { path: "secrets.env", reason: "config" });
		assert.equal(r.isError, false, r.text);
		assert.equal(existsSync(adapter.hostPath(id, "/workspace/public.env")), true);
		assert.equal(existsSync(adapter.hostPath(id, "/workspace/secrets.env")), false);
	});
});

test("a declined or dismissed upload copies nothing", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "secrets.env"), "TOKEN=x");
		h.ui.answers.push("Decline");
		const declined = await h.callTool("request_upload", { path: "secrets.env", reason: "config" });
		assert.match(declined.text, /declined/i);
		const dismissed = await h.callTool("request_upload", { path: "secrets.env", reason: "config" });
		assert.match(dismissed.text, /declined/i);
		assert.equal(existsSync(adapter.hostPath(id, "/workspace/secrets.env")), false);
	});
});

test("a download offer, once approved, writes the Sandbox file into the host directory", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(adapter.hostPath(id, "/workspace/report.md"), "# done\n");
		h.ui.answers.push("Approve");
		const r = await h.callTool("offer_download", { path: "report.md", reason: "the final report" });
		assert.equal(r.isError, false, r.text);
		assert.match(h.ui.prompts[0]!, /the final report/);
		assert.equal(readFileSync(join(h.cwd, "report.md"), "utf8"), "# done\n");
	});
});

test("the user can change a download's destination, or decline it and nothing is written on the host", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(adapter.hostPath(id, "/workspace/out/report.md"), "r");
		h.ui.answers.push("Change path", "results");
		const moved = await h.callTool("offer_download", { path: "/workspace/out", reason: "results" });
		assert.equal(moved.isError, false, moved.text);
		assert.equal(readFileSync(join(h.cwd, "results/out/report.md"), "utf8"), "r");

		h.ui.answers.push("Decline");
		const declined = await h.callTool("offer_download", { path: "out/report.md", reason: "again" });
		assert.match(declined.text, /declined/i);
		assert.equal(existsSync(join(h.cwd, "report.md")), false);
	});
});

test("a download never replaces an existing host path without confirmation", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "report.md"), "mine");
		put(adapter.hostPath(id, "/workspace/report.md"), "theirs");
		h.ui.answers.push("Approve", false);
		const kept = await h.callTool("offer_download", { path: "report.md", reason: "r" });
		assert.match(kept.text, /declined/i);
		assert.equal(readFileSync(join(h.cwd, "report.md"), "utf8"), "mine");
		assert.match(h.ui.prompts[1]!, /report\.md/);

		h.ui.answers.push("Approve", true);
		const replaced = await h.callTool("offer_download", { path: "report.md", reason: "r" });
		assert.equal(replaced.isError, false, replaced.text);
		assert.equal(readFileSync(join(h.cwd, "report.md"), "utf8"), "theirs");
	});
});

test("a downloaded directory loses links and special permission bits from the Sandbox", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(adapter.hostPath(id, "/workspace/dist/app.js"), "ok");
		symlinkSync("/etc/passwd", adapter.hostPath(id, "/workspace/dist/passwd"));
		const tool = adapter.hostPath(id, "/workspace/dist/tool");
		put(tool, "#!/bin/sh\n");
		chmodSync(tool, 0o4777);
		h.ui.answers.push("Approve");
		const r = await h.callTool("offer_download", { path: "dist", reason: "build" });
		assert.equal(r.isError, false, r.text);
		assert.equal(readFileSync(join(h.cwd, "dist/app.js"), "utf8"), "ok");
		assert.throws(() => lstatSync(join(h.cwd, "dist/passwd")), "the symlink was dropped");
		assert.equal(statSync(join(h.cwd, "dist/tool")).mode & 0o7777, 0o755);
		assert.match(r.text, /passwd/);
	});
});

test("a download of a missing Sandbox path fails without asking the user", async () => {
	await withSandbox(async (h) => {
		const r = await h.callTool("offer_download", { path: "nope.txt", reason: "r" });
		assert.equal(r.isError, true);
		assert.match(r.text, /nope\.txt/);
		assert.deepEqual(h.ui.prompts, []);
	});
});

test("without a user to approve, transfer requests are refused and nothing moves", async () => {
	await withSandbox(
		async (h, adapter, id) => {
			put(join(h.cwd, "data.csv"), "a,b\n");
			put(adapter.hostPath(id, "/workspace/report.md"), "r");
			const up = await h.callTool("request_upload", { path: "data.csv", reason: "r" });
			assert.equal(up.isError, true);
			assert.match(up.text, /approve/);
			const down = await h.callTool("offer_download", { path: "report.md", reason: "r" });
			assert.equal(down.isError, true);
			assert.equal(existsSync(adapter.hostPath(id, "/workspace/data.csv")), false);
			assert.equal(existsSync(join(h.cwd, "report.md")), false);
		},
		{ ui: false },
	);
});

test("/sbx-upload and /sbx-download move files for the user without asking", async () => {
	await withSandbox(async (h, adapter, id) => {
		put(join(h.cwd, "my file.txt"), "hello");
		await h.session.prompt('/sbx-upload "my file.txt" inbox');
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/inbox/my file.txt"), "utf8"), "hello");

		put(adapter.hostPath(id, "/workspace/result.txt"), "made in the Sandbox");
		await h.session.prompt("/sbx-download result.txt downloads");
		assert.equal(readFileSync(join(h.cwd, "downloads/result.txt"), "utf8"), "made in the Sandbox");
		assert.deepEqual(h.ui.prompts, []);
		assert.equal(h.ui.notifications.filter((n) => n.type === "error").length, 0, JSON.stringify(h.ui.notifications));
	});
});

// --- subagent children (pi-subagents, same process) -----------------------------------------------------------

type ToolResult = { text: string; isError: boolean };
const textOf = (content: string | { type: string; text?: string }[]) =>
	typeof content === "string" ? content : content.map((c) => c.text ?? "").join("");

/** Scripts the root to spawn one `agentType` child, and the child to call `tool` once; returns the child's result. */
async function childCalls(h: Seam1, agentType: string, tool: string, args: Parameters<typeof fauxToolCall>[1]) {
	let result: ToolResult | undefined;
	const step: FauxResponseStep = (context) => {
		const first = context.messages.find((m) => m.role === "user");
		const isChild = first ? textOf(first.content).includes("task:transfer") : false;
		const last = context.messages.filter((m) => m.role === "toolResult").at(-1);
		if (!isChild) {
			if (last) return fauxAssistantMessage(fauxText("parent done"));
			return fauxAssistantMessage(
				fauxToolCall("subagent", {
					prompt: "task:transfer",
					description: "child",
					subagent_type: agentType,
					run_in_background: false,
				}),
				{ stopReason: "toolUse" },
			);
		}
		if (last?.role === "toolResult") {
			result = { text: textOf(last.content), isError: last.isError };
			return fauxAssistantMessage(fauxText("child done"));
		}
		return fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
	};
	h.faux.setResponses(Array(4).fill(step));
	await h.session.prompt("go");
	if (!result) throw new Error("the child produced no tool result");
	return result;
}

async function withSubagents(body: (h: Seam1, adapter: TempDirAdapter, id: string) => Promise<void>, ui = true) {
	const adapter = createTempDirAdapter();
	installDouble(adapter);
	const h = await startSeam1({ extensions: [], installed: [installedDoublePath, subagentsPath], env: sandboxEnv, ui });
	try {
		// A custom agent type that lists the transfer tools; children of the default types do not get them.
		put(
			join(process.env.PI_CODING_AGENT_DIR!, "agents/transfer.md"),
			"---\ndescription: Transfers files\ntools: read, bash, request_upload, offer_download\n---\nYou move files.\n",
		);
		const [sandbox] = await adapter.list();
		await body(h, adapter, sandbox!.id);
		assert.deepEqual(h.networkAttempts, [], "Seam 1 must not reach the network");
	} finally {
		await h.dispose();
	}
}

test("a subagent's upload request is approved in the user's session", async () => {
	await withSubagents(async (h, adapter, id) => {
		put(join(h.cwd, "data.csv"), "a,b\n");
		h.ui.answers.push("Approve");
		const r = await childCalls(h, "transfer", "request_upload", { path: "data.csv", reason: "child needs it" });
		assert.equal(r.isError, false, r.text);
		assert.equal(h.ui.prompts.length, 1, "the root's UI showed the request");
		assert.match(h.ui.prompts[0]!, /subagent/i);
		assert.match(h.ui.prompts[0]!, /child needs it/);
		assert.equal(readFileSync(adapter.hostPath(id, "/workspace/data.csv"), "utf8"), "a,b\n");
	});
});

test("a subagent's download offer declined in the user's session writes nothing on the host", async () => {
	await withSubagents(async (h, adapter, id) => {
		put(adapter.hostPath(id, "/workspace/report.md"), "r");
		h.ui.answers.push("Decline");
		const r = await childCalls(h, "transfer", "offer_download", { path: "report.md", reason: "child report" });
		assert.match(r.text, /declined/i);
		assert.match(h.ui.prompts[0]!, /child report/);
		assert.equal(existsSync(join(h.cwd, "report.md")), false);
	});
});

test("a subagent cannot transfer when the user's session has no UI", async () => {
	await withSubagents(async (h) => {
		put(join(h.cwd, "data.csv"), "a,b\n");
		const r = await childCalls(h, "transfer", "request_upload", { path: "data.csv", reason: "r" });
		assert.equal(r.isError, true);
		assert.match(r.text, /approve/);
	}, false);
});

test("children of the default agent types do not get the transfer tools at all", async () => {
	await withSubagents(async (h, adapter, id) => {
		put(join(h.cwd, "data.csv"), "a,b\n");
		const r = await childCalls(h, "general-purpose", "request_upload", { path: "data.csv", reason: "r" });
		assert.equal(r.isError, true);
		assert.match(r.text, /not found/i);
		assert.deepEqual(h.ui.prompts, []);
		assert.equal(existsSync(adapter.hostPath(id, "/workspace/data.csv")), false);
	});
});
