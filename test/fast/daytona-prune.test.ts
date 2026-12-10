// `pi-sbx prune` deletes the daytona adapter's Unused images (#101), driven over the real adapter on a double of the
// SDK's image and Sandbox listing: what it lists and asks, its exit code, and which images the double has left.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createDaytonaAdapter, type DaytonaSdk } from "../../src/adapters/daytona.ts";
import { prune, type PruneOptions } from "../../src/prune.ts";
import { updateEntry } from "../../src/registry.ts";
import { tempDir } from "../helpers/temp.ts";

beforeEach(() => {
	process.env.PI_SBX_CONFIG_DIR = tempDir("daytona-prune-config");
	process.env.DAYTONA_API_KEY = "dtn_test";
});

const apiError = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString();

interface FakeImage {
	id: string;
	name?: string;
	status: string;
	bytes?: number;
	createdAt: string;
	updatedAt: string;
}
interface FakeSandbox {
	id: string;
	state: string;
	labels: Record<string, string>;
	image?: { id: string };
}

function setup() {
	const images = new Map<string, FakeImage>();
	const sandboxes = new Map<string, FakeSandbox>();
	/** Answers `images.delete` with 409 for these ids (a live Sandbox the listing missed). */
	const conflicts = new Set<string>();
	/** Deleted Sandboxes search still shows as they were (search is eventually consistent). */
	const ghosts: FakeSandbox[] = [];
	const handle = (sb: FakeSandbox) => ({
		id: sb.id,
		get state() {
			return sb.state;
		},
		get image() {
			return sb.image;
		},
		refreshData: async () => {
			if (!sandboxes.has(sb.id)) throw apiError("not found", 404);
		},
		delete: async () => void (sandboxes.delete(sb.id), ghosts.push(sb)),
	});
	const client = {
		images: {
			iter: async function* () {
				for (const i of images.values()) yield { ...i };
			},
			get: async (ref: string) => {
				const image = [...images.values()].find((i) => i.id === ref || i.name === ref);
				if (!image) throw apiError("image not found", 404);
				return { ...image };
			},
			delete: async (id: string) => {
				if (conflicts.has(id)) throw Object.assign(apiError("image in use", 409), { name: "ConflictError" });
				if (!images.delete(id)) throw apiError("image not found", 404);
			},
		},
		get: async (id: string) => {
			const sb = sandboxes.get(id);
			if (!sb) throw apiError("not found", 404);
			return handle(sb);
		},
		searchIter: async function* (options: { labels?: Record<string, string> } = {}) {
			for (const sb of [...sandboxes.values(), ...ghosts]) if (Object.entries(options.labels ?? {}).every(([k, v]) => sb.labels[k] === v)) yield handle(sb);
		},
	};
	const sdk = { Daytona: class { v2 = client; }, DEFAULT_V2_API_URL: "https://api.daytona.test" } as unknown as DaytonaSdk;
	const adapter = createDaytonaAdapter({ sdk });
	let next = 0;
	/** An image named `name` (`pi-sbx-<key>` by default), ready and last updated an hour ago unless told otherwise. */
	const image = (key: string, fields: Partial<FakeImage> = {}) => {
		const i = { id: `img_${++next}`, name: `pi-sbx-${key}`, status: "ready", createdAt: HOUR_AGO, updatedAt: HOUR_AGO, ...fields };
		images.set(i.id, i);
		return i.id;
	};
	/** A Sandbox of pi-sbx (or, with `labels`, of anything else in the organization) created from image `imageId`. */
	const sandbox = (imageId: string | undefined, state = "stopped", labels: Record<string, string> = { "pi-sandboxed.adapter": "daytona" }) => {
		const id = `sbx_${++next}`;
		sandboxes.set(id, { id, state, labels, image: imageId ? { id: imageId } : undefined });
		return id;
	};
	const left = () => [...images.values()].map((i) => i.name ?? i.id).sort();
	return { adapter, image, sandbox, left, conflicts, images };
}

/** Makes `id` an Orphaned Sandbox: its only session is gone. */
const orphan = (id: string) => updateEntry("daytona", id, "/repo", (e) => Object.assign(e, { sessions: [{ id: "gone" }] }));

async function run(adapter: ReturnType<typeof setup>["adapter"], options: PruneOptions) {
	const lines: string[] = [];
	const code = await prune({ daytona: adapter }, options, (line) => lines.push(line));
	return { code, lines, out: lines.join("\n") };
}

test("prune deletes a pi-sbx image no Sandbox uses, listed with its size, and keeps those any Sandbox of the organization uses", async () => {
	const { adapter, image, sandbox, left } = setup();
	image("a", { bytes: 1.5 * 2 ** 30 });
	sandbox(image("b"), "started");
	sandbox(image("c")); // stopped, unknown owner: not removed by plain prune
	sandbox(image("d"), "stopped", { other: "tool" }); // not pi-sbx's Sandbox, still its image
	sandbox(image("e"), "destroyed"); // gone: its image is unused
	image("f", { name: "someone-elses" });
	const anonymous = image("g", { name: undefined });
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 0);
	assert.match(r.out, /^Unused images\n {2}daytona pi-sbx-a · built .+ · 1\.50 GiB\n {2}daytona pi-sbx-e · built [^·]+$/m);
	assert.doesNotMatch(r.out, /pi-sbx-[bcd]|someone|img_/);
	assert.deepEqual(r.lines.slice(-2), ["daytona: pi-sbx-a: deleted", "daytona: pi-sbx-e: deleted"]);
	assert.deepEqual(left(), [anonymous, "pi-sbx-b", "pi-sbx-c", "pi-sbx-d", "someone-elses"].sort());
});

test("an image still building, or updated less than 15 minutes ago, is kept", async () => {
	const { adapter, image, left } = setup();
	image("a", { status: "pending" });
	image("b", { status: "building" });
	image("c", { updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
	image("d", { status: "failed" });
	const r = await run(adapter, { yes: true });
	assert.equal(r.code, 0);
	assert.equal(r.lines.at(-1), "daytona: pi-sbx-d: deleted");
	assert.deepEqual(left(), ["pi-sbx-a", "pi-sbx-b", "pi-sbx-c"]);
});

test("an image whose only Sandbox prune removes goes in the same run, under one confirmation, though search still shows the Sandbox", async () => {
	const { adapter, image, sandbox, left } = setup();
	const id = sandbox(image("a"));
	orphan(id);
	const questions: string[] = [];
	const r = await run(adapter, { confirm: async (q) => (questions.push(q), true) });
	assert.equal(r.code, 0);
	assert.deepEqual(questions, ["Remove this Sandbox and this Unused image? [y/N] "]);
	assert.deepEqual(r.lines.slice(-2), [`daytona: ${id}: removed`, "daytona: pi-sbx-a: deleted"]);
	assert.deepEqual(left(), []);
});

test("an image taken into use while confirming, or one Daytona refuses with 409, is skipped without failing", async () => {
	const { adapter, image, sandbox, left, conflicts } = setup();
	const a = image("a");
	conflicts.add(image("b"));
	const r = await run(adapter, { confirm: async () => (sandbox(a, "started"), true) });
	assert.equal(r.code, 0);
	assert.deepEqual(r.lines.slice(-2), ["daytona: pi-sbx-a: skipped, in use", "daytona: pi-sbx-b: skipped, in use"]);
	assert.deepEqual(left(), ["pi-sbx-a", "pi-sbx-b"]);
});

test("an image deleted while confirming is already gone", async () => {
	const { adapter, image, images } = setup();
	const a = image("a");
	const r = await run(adapter, { confirm: async () => (images.delete(a), true) });
	assert.equal(r.code, 0);
	assert.equal(r.lines.at(-1), "daytona: pi-sbx-a: already gone");
});

test("prune <id> deletes no image", async () => {
	const { adapter, image, sandbox, left } = setup();
	image("a");
	const id = sandbox(image("b"));
	const r = await run(adapter, { ids: [id], yes: true });
	assert.equal(r.code, 0);
	assert.doesNotMatch(r.out, /Unused images/);
	assert.deepEqual(left(), ["pi-sbx-a", "pi-sbx-b"]);
});
