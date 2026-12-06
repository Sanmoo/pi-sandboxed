// Loaded skills are mirrored into the Sandbox at their host paths, so the system prompt's skill locations work there.
import assert from "node:assert/strict";
import { lstatSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createExtension } from "../../src/index.ts";
import { type Seam1, startSeam1 } from "../helpers/seam1.ts";
import { skillsHome, writeSkill } from "../helpers/skills.ts";
import { createTempDirAdapter, type TempDirAdapter } from "../helpers/temp-dir-adapter.ts";
import { tempDir } from "../helpers/temp.ts";

/** Records the Sandbox directories every `send` extracts into. */
function countSends(adapter: TempDirAdapter): string[] {
	const destinations: string[] = [];
	const send = adapter.send.bind(adapter);
	adapter.send = (id, tar, destination) => (destinations.push(destination), send(id, tar, destination));
	return destinations;
}

async function withSkills(home: string, body: (h: Seam1, adapter: TempDirAdapter, sandboxId: string) => Promise<void>) {
	const adapter = createTempDirAdapter();
	const h = await startSeam1({
		extensions: [createExtension({ double: adapter })],
		env: { PI_SBX: "1", PI_SBX_ADAPTER: "double", HOME: home },
	});
	try {
		const [sandbox] = await adapter.list();
		assert.ok(sandbox, "a Sandbox was created");
		await body(h, adapter, sandbox.id);
	} finally {
		await h.dispose();
	}
}

test("loaded skills are readable in the Sandbox at their host paths, symlinked skill dirs included", async () => {
	const { home, skills } = skillsHome();
	const plain = writeSkill(skills, "plain");
	const linked = join(skills, "linked");
	symlinkSync(writeSkill(tempDir("elsewhere"), "linked"), linked);
	await withSkills(home, async (h, adapter, id) => {
		const read = await h.callTool("read", { path: join(plain, "SKILL.md") });
		assert.equal(read.isError, false, read.text);
		assert.match(read.text, /# plain/);
		const viaLink = await h.callTool("read", { path: join(linked, "SKILL.md") });
		assert.equal(viaLink.isError, false, viaLink.text);
		assert.match(viaLink.text, /# linked/);
		assert.ok(lstatSync(adapter.hostPath(id, linked)).isDirectory(), "the symlink is copied as the directory it points to");
		const script = await h.callTool("bash", { command: `bash ${join(linked, "scripts", "run.sh")}` });
		assert.equal(script.text.trim(), "ran linked");
	});
});

test("skills are sent once per Sandbox, all in one send: later runs do not resend them", async () => {
	const { home, skills } = skillsHome();
	const plain = writeSkill(skills, "plain");
	writeSkill(skills, "other");
	await withSkills(home, async (h, adapter) => {
		const sends = countSends(adapter);
		await h.callTool("read", { path: join(plain, "SKILL.md") });
		await h.callTool("read", { path: join(plain, "SKILL.md") });
		assert.deepEqual(sends, ["/"]);
	});
});

test("a skill that cannot be mirrored warns once and leaves the Sandbox usable", async () => {
	const { home, skills } = skillsHome();
	const broken = writeSkill(skills, "broken");
	symlinkSync(join(broken, "missing"), join(broken, "dangling"));
	await withSkills(home, async (h) => {
		const first = await h.callTool("bash", { command: "echo ok" });
		assert.equal(first.text.trim(), "ok");
		await h.callTool("bash", { command: "true" });
		const warnings = h.ui.notifications.filter((n) => n.type === "warning" && /skill/i.test(n.message));
		assert.equal(warnings.length, 1, h.ui.notifications.map((n) => n.message).join("\n"));
		assert.match(warnings[0]!.message, new RegExp(broken));
		assert.equal(h.ui.statuses.get("pi-sbx"), "sbx · double · running");
	});
});
