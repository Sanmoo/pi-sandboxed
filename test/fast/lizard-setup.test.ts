// Seam 3: `pi-sbx lizard-setup` run as a process against a fake Lizard API served locally (LIZARD_API_URL).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../helpers/temp.ts";

const repoRoot = join(import.meta.dirname, "../..");
const KEY = "liz_valid";
const PROJECTS = [
	{ id: "proj-a", name: "Alpha", slug: "alpha", workspaceId: "ws" },
	{ id: "proj-b", name: "Beta", slug: "beta", workspaceId: "ws" },
];

/** A fake Lizard API knowing one key; records every request it gets. */
async function fakeLizard() {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (req.headers["x-api-key"] !== KEY) return send(401, { error: "Unauthorized", message: "Invalid API key" });
		if (req.method === "GET" && req.url === "/api/projects") return send(200, PROJECTS);
		send(404, { error: "Not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() };
}

interface Run {
	status: number | null;
	stdout: string;
	stderr: string;
	config?: Record<string, any>;
	configText?: string;
	/** The key file's content and permission bits, when it exists. */
	keyFile?: { text: string; mode: number };
	requests: string[];
}

/** Runs `pi-sbx lizard-setup` typing `input`, with `key` as LIZARD_API_KEY (unset when empty); `config` is written first. */
async function runSetup(
	input: string,
	{ key = KEY, config, keyFile }: { key?: string; config?: object; keyFile?: string } = {},
): Promise<Run> {
	const home = tempDir("lizard-setup");
	const configDir = join(home, "config");
	const configFile = join(configDir, "config.json");
	const keyPath = join(configDir, "lizard-api-key");
	if (config) mkdirSync(configDir, { recursive: true }), writeFileSync(configFile, JSON.stringify(config));
	if (keyFile) mkdirSync(configDir, { recursive: true }), writeFileSync(keyPath, keyFile);
	const lizard = await fakeLizard();
	try {
		const child = spawn(process.execPath, [join(repoRoot, "bin/pi-sbx.js"), "lizard-setup"], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, PI_SBX_CONFIG_DIR: configDir, LIZARD_API_URL: lizard.url, ...(key && { LIZARD_API_KEY: key }) },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.stdin.end(input);
		const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
		const configText = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
		const keyFileState = existsSync(keyPath) ? { text: readFileSync(keyPath, "utf8"), mode: statSync(keyPath).mode & 0o777 } : undefined;
		return { status, stdout, stderr, configText, config: configText && JSON.parse(configText), keyFile: keyFileState, requests: lizard.requests };
	} finally {
		lizard.close();
	}
}

test("setup lists the account's projects and saves the chosen one with the US region by default", async () => {
	const r = await runSetup("2\n\n");
	assert.equal(r.status, 0, r.stderr);
	for (const p of PROJECTS) assert.match(r.stdout, new RegExp(`${p.name}.*${p.id}`));
	assert.match(r.stdout, /us-east-1/);
	assert.deepEqual(r.config, { lizard: { projectId: "proj-b", region: "us-east-1" } });
	assert.ok(!r.configText?.includes(KEY), "the key never goes in config.json");
	assert.equal(r.keyFile, undefined, "the key file is only written when asked");
});

test("setup can save LIZARD_API_KEY in an owner-only key file", async () => {
	const r = await runSetup("1\n\ny\n");
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.keyFile, { text: `${KEY}\n`, mode: 0o600 });
	assert.ok(!r.configText?.includes(KEY));
});

test("without LIZARD_API_KEY setup uses the key file and does not offer to save it again", async () => {
	const r = await runSetup("1\n\n", { key: "", keyFile: `${KEY}\n` });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.config, { lizard: { projectId: "proj-a", region: "us-east-1" } });
	assert.doesNotMatch(r.stdout, /key file/i);
});

test("a project can be chosen by id and the region typed", async () => {
	const r = await runSetup("proj-a\neu-west-lim-a\n");
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.config, { lizard: { projectId: "proj-a", region: "eu-west-lim-a" } });
});

test("without LIZARD_API_KEY setup says to set it, calls nothing and saves nothing", async () => {
	const r = await runSetup("1\n\n", { key: "" });
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /LIZARD_API_KEY/);
	assert.match(r.stderr, /lizard-api-key/);
	assert.match(r.stderr, /nothing saved/);
	assert.deepEqual(r.requests, []);
	assert.equal(r.configText, undefined);
});

test("with an invalid key setup says the key was refused and saves nothing", async () => {
	const r = await runSetup("1\n\n", { key: "liz_wrong" });
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /LIZARD_API_KEY.*(invalid|refused)/i);
	assert.match(r.stderr, /nothing saved/);
	assert.equal(r.configText, undefined);
});

test("an unknown project choice saves nothing", async () => {
	for (const input of ["9\n\n", "proj-z\n\n", ""]) {
		const r = await runSetup(input);
		assert.notEqual(r.status, 0, JSON.stringify(input));
		assert.match(r.stderr, /nothing saved/);
		assert.equal(r.configText, undefined);
	}
});

test("a second run proposes the saved values and keeps the config's other blocks", async () => {
	const lambdaMicrovm = { region: "us-west-2", bucket: "b", buildRoleArn: "arn" };
	const r = await runSetup("\n\n", { config: { adapter: "docker", lambdaMicrovm, lizard: { projectId: "proj-b", region: "eu-west-lim-a" } } });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /\[2\]/);
	assert.match(r.stdout, /\[eu-west-lim-a\]/);
	assert.deepEqual(r.config, { adapter: "docker", lambdaMicrovm, lizard: { projectId: "proj-b", region: "eu-west-lim-a" } });
});
