// Seam 3: `pi-sbx lambda-microvm-setup` run as a process against a fake STS, S3 and IAM served locally (AWS_ENDPOINT_URL).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../helpers/temp.ts";

const repoRoot = join(import.meta.dirname, "../..");
const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const BUCKET = `pi-sbx-${ACCOUNT}-${REGION}`;
const ROLE = "pi-sbx-microvm-build";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/${ROLE}`;
const KEY_ID = "AKIAFAKEKEYID0000000";
const SECRET = "fakeSecretAccessKey0123456789abcdefghijk";

interface AwsState {
	/** Buckets by name: their lifecycle and public access block bodies, once set. */
	buckets: Map<string, { lifecycle?: string; publicAccessBlock?: string }>;
	/** Roles by name: their trust policy and inline policies. */
	roles: Map<string, { trust: string; policies: Map<string, string> }>;
}

/** A fake AWS for one identity, denied `denied` (IAM action names); records the action of every request. */
async function fakeAws(state: AwsState, denied: string[]) {
	const actions: string[] = [];
	const xml = (res: import("node:http").ServerResponse, status: number, body: string) => {
		res.writeHead(status, { "content-type": "text/xml" });
		res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
	};
	const queryError = (res: import("node:http").ServerResponse, status: number, code: string) =>
		xml(res, status, `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${code}</Message></Error><RequestId>r</RequestId></ErrorResponse>`);
	const queryOk = (res: import("node:http").ServerResponse, action: string, result = "") =>
		xml(res, 200, `<${action}Response><${action}Result>${result}</${action}Result><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></${action}Response>`);
	const role = (name: string) =>
		`<Role><Path>/</Path><RoleName>${name}</RoleName><RoleId>AROAFAKE</RoleId><Arn>arn:aws:iam::${ACCOUNT}:role/${name}</Arn><CreateDate>2026-01-01T00:00:00Z</CreateDate></Role>`;

	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const service = /Credential=[^/]+\/[^/]+\/[^/]+\/([^/]+)\//.exec(req.headers.authorization ?? "")?.[1];
		if (!(req.headers.authorization ?? "").includes(`Credential=${KEY_ID}/`)) return queryError(res, 403, "InvalidClientTokenId");
		if (service === "s3") {
			const url = new URL(req.url ?? "/", "http://x");
			const name = url.pathname.split("/")[1];
			const sub = [...url.searchParams.keys()][0];
			const action =
				req.method === "HEAD" ? "s3:ListBucket"
				: req.method === "PUT" && !sub ? "s3:CreateBucket"
				: req.method === "PUT" && sub === "lifecycle" ? "s3:PutLifecycleConfiguration"
				: req.method === "PUT" && sub === "publicAccessBlock" ? "s3:PutBucketPublicAccessBlock"
				: `s3:unknown ${req.method} ${req.url}`;
			actions.push(action);
			const bucket = state.buckets.get(name);
			if (denied.includes(action)) {
				if (req.method === "HEAD") return res.writeHead(403).end();
				return xml(res, 403, "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>");
			}
			if (action === "s3:ListBucket") return res.writeHead(bucket ? 200 : 404).end();
			if (action === "s3:CreateBucket") {
				if (bucket) return xml(res, 409, "<Error><Code>BucketAlreadyOwnedByYou</Code><Message>owned</Message></Error>");
				if (!body.includes(`<LocationConstraint>${REGION}</LocationConstraint>`)) {
					return xml(res, 400, "<Error><Code>IllegalLocationConstraintException</Code><Message>region</Message></Error>");
				}
				state.buckets.set(name, {});
				return res.writeHead(200).end();
			}
			if (!bucket) return xml(res, 404, "<Error><Code>NoSuchBucket</Code><Message>none</Message></Error>");
			if (action === "s3:PutLifecycleConfiguration") bucket.lifecycle = body;
			else if (action === "s3:PutBucketPublicAccessBlock") bucket.publicAccessBlock = body;
			else return xml(res, 400, "<Error><Code>NotImplemented</Code><Message>fake</Message></Error>");
			return res.writeHead(200).end();
		}
		const params = new URLSearchParams(body);
		const name = params.get("Action") ?? "";
		const action = `${service}:${name}`;
		actions.push(action);
		if (denied.includes(action)) return queryError(res, 403, "AccessDenied");
		if (action === "sts:GetCallerIdentity") {
			return queryOk(res, name, `<Arn>arn:aws:sts::${ACCOUNT}:assumed-role/Dev/me</Arn><UserId>AROAX:me</UserId><Account>${ACCOUNT}</Account>`);
		}
		const roleName = params.get("RoleName") ?? "";
		const existing = state.roles.get(roleName);
		switch (action) {
			case "iam:GetRole":
				return existing ? queryOk(res, name, role(roleName)) : queryError(res, 404, "NoSuchEntity");
			case "iam:CreateRole":
				if (existing) return queryError(res, 409, "EntityAlreadyExists");
				state.roles.set(roleName, { trust: params.get("AssumeRolePolicyDocument") ?? "", policies: new Map() });
				return queryOk(res, name, role(roleName));
			case "iam:UpdateAssumeRolePolicy":
				if (!existing) return queryError(res, 404, "NoSuchEntity");
				existing.trust = params.get("PolicyDocument") ?? "";
				return queryOk(res, name);
			case "iam:PutRolePolicy":
				if (!existing) return queryError(res, 404, "NoSuchEntity");
				existing.policies.set(params.get("PolicyName") ?? "", params.get("PolicyDocument") ?? "");
				return queryOk(res, name);
			case "iam:SimulatePrincipalPolicy": {
				if (params.get("PolicySourceArn") !== `arn:aws:iam::${ACCOUNT}:role/Dev`) return queryError(res, 400, "NoSuchEntity");
				const names = [...params.entries()].filter(([k]) => k.startsWith("ActionNames.member.")).map(([, v]) => v);
				const results = names.map(
					(a) => `<member><EvalActionName>${a}</EvalActionName><EvalResourceName>*</EvalResourceName><EvalDecision>${denied.includes(a) ? "implicitDeny" : "allowed"}</EvalDecision></member>`,
				);
				return queryOk(res, name, `<EvaluationResults>${results.join("")}</EvaluationResults><IsTruncated>false</IsTruncated>`);
			}
		}
		queryError(res, 400, "InvalidAction");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, actions, close: () => server.close() };
}

const emptyAws = (): AwsState => ({ buckets: new Map(), roles: new Map() });

interface Run {
	status: number | null;
	stdout: string;
	stderr: string;
	/** The saved config.json, parsed (undefined when there is none). */
	config?: Record<string, any>;
	configText?: string;
	/** IAM action of every request the fake got, in order. */
	actions: string[];
}

/** Runs `pi-sbx lambda-microvm-setup` typing `input`, against `state` with `denied` actions; `config` is written first. */
async function runSetup(input: string, state: AwsState, { denied = [], config }: { denied?: string[]; config?: object } = {}): Promise<Run> {
	const home = tempDir("lambda-setup");
	const configDir = join(home, "config");
	const configFile = join(configDir, "config.json");
	if (config) mkdirSync(configDir, { recursive: true }), writeFileSync(configFile, JSON.stringify(config));
	const aws = await fakeAws(state, denied);
	try {
		const child = spawn(process.execPath, [join(repoRoot, "bin/pi-sbx.js"), "lambda-microvm-setup"], {
			cwd: home,
			env: {
				PATH: process.env.PATH,
				HOME: home,
				PI_SBX_CONFIG_DIR: configDir,
				AWS_ENDPOINT_URL: aws.url,
				AWS_REGION: REGION,
				AWS_ACCESS_KEY_ID: KEY_ID,
				AWS_SECRET_ACCESS_KEY: SECRET,
				AWS_EC2_METADATA_DISABLED: "true",
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.stdin.end(input);
		const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
		const configText = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
		return { status, stdout, stderr, configText, config: configText && JSON.parse(configText), actions: aws.actions };
	} finally {
		aws.close();
	}
}

const mutating = (actions: string[]) => actions.filter((a) => /Create|Put|Update/.test(a));

test("setup shows the account and region and creates nothing without confirmation", async () => {
	for (const input of ["\nn\n", "\n", ""]) {
		const state = emptyAws();
		const r = await runSetup(input, state);
		assert.notEqual(r.status, 0, JSON.stringify(input));
		assert.match(r.stdout, new RegExp(ACCOUNT));
		assert.match(r.stdout, new RegExp(REGION));
		assert.deepEqual(mutating(r.actions), [], JSON.stringify(input));
		assert.equal(state.buckets.size + state.roles.size, 0);
		assert.equal(r.configText, undefined);
	}
});

test("setup creates the private bucket with a 1-day lifecycle and the build role, then saves the config", async () => {
	const state = emptyAws();
	const r = await runSetup("\ny\n", state);
	assert.equal(r.status, 0, r.stderr);
	const bucket = state.buckets.get(BUCKET);
	assert.ok(bucket, "bucket created");
	assert.match(bucket.lifecycle ?? "", /<Days>1<\/Days>/);
	assert.match(bucket.lifecycle ?? "", /<Status>Enabled<\/Status>/);
	for (const flag of ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"]) {
		assert.match(bucket.publicAccessBlock ?? "", new RegExp(`<${flag}>true</${flag}>`), flag);
	}
	const role = state.roles.get(ROLE);
	assert.ok(role, "role created");
	const trust = JSON.parse(role.trust);
	assert.deepEqual(trust.Statement.map((s: any) => [s.Effect, s.Principal.Service, s.Action]), [["Allow", "lambda.amazonaws.com", "sts:AssumeRole"]]);
	const policies = [...role.policies.values()].map((p) => JSON.parse(p));
	assert.deepEqual(policies.flatMap((p) => p.Statement.map((s: any) => [s.Effect, [s.Action].flat(), s.Resource])), [
		["Allow", ["s3:GetObject"], `arn:aws:s3:::${BUCKET}/*`],
	]);
	assert.deepEqual(r.config, { lambdaMicrovm: { region: REGION, bucket: BUCKET, buildRoleArn: ROLE_ARN, architecture: "arm64" } });
});

test("setup saves the chosen architecture, keeps the config's other fields and never saves credentials", async () => {
	const r = await runSetup("x86_64\ny\n", emptyAws(), { config: { adapter: "docker", idleStopMinutes: 5 } });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.config, {
		adapter: "docker",
		idleStopMinutes: 5,
		lambdaMicrovm: { region: REGION, bucket: BUCKET, buildRoleArn: ROLE_ARN, architecture: "x86_64" },
	});
	assert.ok(!r.configText?.includes(KEY_ID) && !r.configText?.includes(SECRET), "no credentials in the config");
});

test("an unknown architecture is refused before anything is created", async () => {
	const state = emptyAws();
	const r = await runSetup("sparc\ny\n", state);
	assert.notEqual(r.status, 0);
	assert.match(r.stderr, /arm64.*x86_64/);
	assert.deepEqual(mutating(r.actions), []);
	assert.equal(r.configText, undefined);
});

test("a second run reuses the bucket and the role, fixing what is missing, without duplicates", async () => {
	const state = emptyAws();
	assert.equal((await runSetup("\ny\n", state)).status, 0);
	// A partial setup: lifecycle, public access block, trust and inline policy lost.
	state.buckets.set(BUCKET, {});
	const role = state.roles.get(ROLE)!;
	role.trust = "{}";
	role.policies.clear();
	const r = await runSetup("\ny\n", state);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(!r.actions.includes("s3:CreateBucket") && !r.actions.includes("iam:CreateRole"), "nothing created twice");
	assert.equal(state.buckets.size, 1);
	assert.equal(state.roles.size, 1);
	assert.match(state.buckets.get(BUCKET)?.lifecycle ?? "", /<Days>1<\/Days>/);
	assert.ok(state.buckets.get(BUCKET)?.publicAccessBlock);
	assert.equal(JSON.parse(role.trust).Statement[0].Principal.Service, "lambda.amazonaws.com");
	assert.equal(role.policies.size, 1);
	assert.match(r.stdout, /reus/i);
});

test("without iam:SimulatePrincipalPolicy, setup prints the whole minimal policy and says it could not check", async () => {
	const r = await runSetup("\ny\n", emptyAws(), { denied: ["iam:SimulatePrincipalPolicy"] });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /iam:SimulatePrincipalPolicy/);
	const policy = printedPolicy(r.stdout);
	const actions = policy.Statement.flatMap((s: any) => [s.Action].flat());
	for (const a of ["lambda:RunMicrovm", "lambda:CreateMicrovmAuthToken", "iam:PassRole", "s3:PutObject", "s3:DeleteObject", "pricing:GetProducts"]) assert.ok(actions.includes(a), a);
	const passRole = policy.Statement.find((s: any) => [s.Action].flat().includes("iam:PassRole"));
	assert.equal(passRole.Resource, ROLE_ARN);
	assert.ok(r.config?.lambdaMicrovm, "config still saved");
});

test("a missing permission of the minimal policy is named and printed as JSON, alone", async () => {
	const r = await runSetup("\ny\n", emptyAws(), { denied: ["lambda:RunMicrovm", "s3:DeleteObject"] });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /lambda:RunMicrovm/);
	const actions = printedPolicy(r.stdout).Statement.flatMap((s: any) => [s.Action].flat());
	assert.deepEqual(actions.sort(), ["lambda:RunMicrovm", "s3:DeleteObject"]);
});

test("with every permission, setup says so and prints no policy", async () => {
	const r = await runSetup("\ny\n", emptyAws());
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.stdout, /"Statement"/);
});

test("a setup step without permission is named with the minimal policy as JSON, and nothing is saved", async () => {
	for (const step of ["s3:CreateBucket", "iam:CreateRole"]) {
		const r = await runSetup("\ny\n", emptyAws(), { denied: [step] });
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, new RegExp(`missing permission ${step}`));
		const statements = printedPolicy(r.stderr).Statement;
		const resourceOf = (action: string) => statements.find((s: any) => [s.Action].flat().includes(action))?.Resource;
		assert.equal(resourceOf("s3:CreateBucket"), `arn:aws:s3:::${BUCKET}`);
		assert.equal(resourceOf("iam:CreateRole"), ROLE_ARN);
		assert.equal(resourceOf("iam:PassRole"), ROLE_ARN, "with what the adapter needs to run");
		assert.equal(resourceOf("lambda:RunMicrovm"), "*");
		assert.equal(r.configText, undefined);
	}
});

/** The JSON policy document printed in `stdout`. */
function printedPolicy(stdout: string) {
	const start = stdout.indexOf("{");
	let depth = 0;
	for (let i = start; i < stdout.length; i++) {
		if (stdout[i] === "{") depth++;
		if (stdout[i] === "}" && --depth === 0) return JSON.parse(stdout.slice(start, i + 1));
	}
	assert.fail(`no policy in:\n${stdout}`);
}
