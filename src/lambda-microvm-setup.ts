// `pi-sbx lambda-microvm-setup`: prepares the AWS account for the lambda-microvm adapter (ADR-0008) and saves its config.
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { BucketLocationConstraint } from "@aws-sdk/client-s3";
import { configDir, type LambdaMicrovmConfig, readConfig } from "./config.ts";

const ROLE_NAME = "pi-sbx-microvm-build";
const ARCHITECTURES = ["arm64", "x86_64"];

/** What the host identity needs at run time (ADR-0008), by resource. */
function minimalStatements(bucket: string, roleArn: string): { Action: string[]; Resource: string }[] {
	const lambda = [
		"CreateMicrovmImage", "UpdateMicrovmImage", "GetMicrovmImage", "GetMicrovmImageVersion", "ListMicrovmImages", "DeleteMicrovmImage",
		"TagResource", "ListTags", "RunMicrovm", "GetMicrovm", "ListMicrovms", "SuspendMicrovm", "ResumeMicrovm", "TerminateMicrovm",
		"CreateMicrovmAuthToken", "PassNetworkConnector",
	];
	return [
		{ Action: lambda.map((a) => `lambda:${a}`), Resource: "*" },
		{ Action: ["iam:PassRole"], Resource: roleArn },
		{ Action: ["s3:PutObject", "s3:DeleteObject"], Resource: `arn:aws:s3:::${bucket}/*` },
		// The Cost estimate's list prices.
		{ Action: ["pricing:GetProducts"], Resource: "*" },
	];
}

/** What setup itself needs, by resource, on top of the minimal statements. */
function setupStatements(bucket: string, roleArn: string): { Action: string[]; Resource: string }[] {
	return [
		{ Action: ["s3:ListBucket", "s3:CreateBucket", "s3:PutBucketPublicAccessBlock", "s3:PutLifecycleConfiguration"], Resource: `arn:aws:s3:::${bucket}` },
		{ Action: ["iam:GetRole", "iam:CreateRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy"], Resource: roleArn },
	];
}

const policyJson = (statements: { Action: string[]; Resource: string }[]) =>
	JSON.stringify({ Version: "2012-10-17", Statement: statements.map((s) => ({ Effect: "Allow", ...s })) }, null, 2);

/** The parts of an AWS SDK error setup reads. */
type AwsError = { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } } | undefined;

/** Setup was denied `action`: the error names it and gives the minimal policy, setup's own included. */
const deniedError = (action: string, policy: string) => new Error(`missing permission ${action}; nothing saved. Ask for this policy:\n${policy}`);

/** The IAM principal to simulate for a caller ARN: an assumed role's session becomes its role. */
function principalArn(callerArn: string): string {
	const assumed = /^arn:([^:]+):sts::(\d+):assumed-role\/([^/]+)\//.exec(callerArn);
	// shortcut: a role with a path is not recovered from the session ARN; its simulation fails and is reported as
	// unchecked. Parse the path from iam:GetRole's answer if users with such roles need the check.
	return assumed ? `arn:${assumed[1]}:iam::${assumed[2]}:role/${assumed[3]}` : callerArn;
}

export async function lambdaMicrovmSetup(): Promise<number> {
	const config = readConfig();
	// Loaded on first use, so other commands never pay for the AWS SDK.
	const [{ STSClient, GetCallerIdentityCommand }, s3sdk, iamsdk] = await Promise.all([
		import("@aws-sdk/client-sts"),
		import("@aws-sdk/client-s3"),
		import("@aws-sdk/client-iam"),
	]);
	const sts = new STSClient({});
	const region = await sts.config.region().catch(() => undefined);
	if (!region) throw new Error("no AWS region; set AWS_REGION or a region in your AWS profile");
	const identity = await sts.send(new GetCallerIdentityCommand({}));
	const account = identity.Account!;
	console.log(`AWS account ${account} (${identity.Arn}), region ${region}.`);

	const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
	const ask = async (prompt: string) => {
		process.stdout.write(prompt);
		const { value, done } = await lines.next();
		return done ? undefined : String(value).trim();
	};
	try {
		const current = config.lambdaMicrovm?.architecture ?? "arm64";
		const architecture = (await ask(`Architecture (${ARCHITECTURES.join(" or ")}) [${current}]: `)) || current;
		if (!ARCHITECTURES.includes(architecture)) throw new Error(`unknown architecture "${architecture}"; expected arm64 or x86_64`);
		const bucket = `pi-sbx-${account}-${region}`;
		// The role's ARN before it exists (setup creates it without a path), for the policy a denial prints.
		const plannedRoleArn = `arn:${identity.Arn!.split(":")[1]}:iam::${account}:role/${ROLE_NAME}`;
		const policy = policyJson([...setupStatements(bucket, plannedRoleArn), ...minimalStatements(bucket, plannedRoleArn)]);
		/** Runs `call`, turning an access denial into an error that names `action`, the permission it needed. */
		const step = async <T>(action: string, call: () => Promise<T>): Promise<T> => {
			try {
				return await call();
			} catch (error) {
				if ((error as AwsError)?.$metadata?.httpStatusCode === 403) throw deniedError(action, policy);
				throw error;
			}
		};
		const answer = await ask(`Create or reuse bucket ${bucket} and role ${ROLE_NAME} in this account and region? [y/N] `);
		if (!/^y(es)?$/i.test(answer ?? "")) {
			process.stderr.write("pi-sbx: cancelled; nothing created or saved\n");
			return 1;
		}

		const s3 = new s3sdk.S3Client({ region });
		const exists = await s3.send(new s3sdk.HeadBucketCommand({ Bucket: bucket })).then(
			() => true,
			(error: AwsError) => {
				if (error?.$metadata?.httpStatusCode === 404) return false;
				if (error?.$metadata?.httpStatusCode === 403) throw deniedError(`s3:ListBucket on bucket ${bucket} (or another account owns it)`, policy);
				throw error;
			},
		);
		if (!exists) {
			await step("s3:CreateBucket", () =>
				s3.send(
					new s3sdk.CreateBucketCommand({
						Bucket: bucket,
						// us-east-1 refuses its own name as a location constraint.
						...(region !== "us-east-1" && { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
					}),
				),
			);
		}
		await step("s3:PutBucketPublicAccessBlock", () =>
			s3.send(
				new s3sdk.PutPublicAccessBlockCommand({
					Bucket: bucket,
					PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
				}),
			),
		);
		// The build zips are deleted after each build; this only catches the ones a failed build left behind.
		await step("s3:PutLifecycleConfiguration", () =>
			s3.send(
				new s3sdk.PutBucketLifecycleConfigurationCommand({
					Bucket: bucket,
					LifecycleConfiguration: { Rules: [{ ID: "pi-sbx-expire", Status: "Enabled", Filter: { Prefix: "" }, Expiration: { Days: 1 } }] },
				}),
			),
		);
		console.log(`Bucket ${bucket}: ${exists ? "reused" : "created"}.`);

		const iam = new iamsdk.IAMClient({ region });
		const trust = JSON.stringify({
			Version: "2012-10-17",
			Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
		});
		const existing = await step("iam:GetRole", () => iam.send(new iamsdk.GetRoleCommand({ RoleName: ROLE_NAME }))).catch((error: AwsError) => {
			if (error?.name === "NoSuchEntityException" || error?.Code === "NoSuchEntity") return undefined;
			throw error;
		});
		let roleArn: string;
		if (existing?.Role?.Arn) {
			roleArn = existing.Role.Arn;
			await step("iam:UpdateAssumeRolePolicy", () => iam.send(new iamsdk.UpdateAssumeRolePolicyCommand({ RoleName: ROLE_NAME, PolicyDocument: trust })));
		} else {
			const created = await step("iam:CreateRole", () =>
				iam.send(
					new iamsdk.CreateRoleCommand({
						RoleName: ROLE_NAME,
						AssumeRolePolicyDocument: trust,
						Description: "pi-sbx: lets Lambda MicroVMs read the image build zips",
					}),
				),
			);
			roleArn = created.Role!.Arn!;
		}
		await step("iam:PutRolePolicy", () =>
			iam.send(
				new iamsdk.PutRolePolicyCommand({
					RoleName: ROLE_NAME,
					PolicyName: "pi-sbx-read-build-zips",
					PolicyDocument: JSON.stringify({
						Version: "2012-10-17",
						Statement: [{ Effect: "Allow", Action: "s3:GetObject", Resource: `arn:aws:s3:::${bucket}/*` }],
					}),
				}),
			),
		);
		console.log(`Role ${ROLE_NAME}: ${existing ? "reused" : "created"}.`);

		const statements = minimalStatements(bucket, roleArn);
		try {
			const missing = new Set<string>();
			for (const { Action, Resource } of statements) {
				const result = await iam.send(
					new iamsdk.SimulatePrincipalPolicyCommand({ PolicySourceArn: principalArn(identity.Arn!), ActionNames: Action, ResourceArns: [Resource] }),
				);
				for (const r of result.EvaluationResults ?? []) if (r.EvalDecision !== "allowed") missing.add(r.EvalActionName!);
			}
			if (missing.size) {
				console.log(`Your identity is missing ${[...missing].join(", ")}. Ask for this policy:\n`);
				const needed = statements.map((s) => ({ ...s, Action: s.Action.filter((a) => missing.has(a)) })).filter((s) => s.Action.length);
				console.log(policyJson(needed));
			} else console.log("Your identity has every permission the adapter needs.");
		} catch (error) {
			const { name, message } = error as Error;
			console.log(`Could not check your permissions (iam:SimulatePrincipalPolicy: ${name ?? message}). The adapter needs this policy:\n`);
			console.log(policyJson(statements));
		}

		const lambdaMicrovm: LambdaMicrovmConfig = { region, bucket, buildRoleArn: roleArn, architecture: architecture as LambdaMicrovmConfig["architecture"] };
		const file = join(configDir(), "config.json");
		mkdirSync(configDir(), { recursive: true });
		// Written aside and renamed over the old file, so a failure never leaves it half written.
		const temp = join(configDir(), `.tmp-${randomUUID()}`);
		try {
			writeFileSync(temp, `${JSON.stringify({ ...readConfig(), lambdaMicrovm }, null, 2)}\n`, { flag: "wx" });
			renameSync(temp, file);
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
		console.log(`Saved lambdaMicrovm in ${file}.`);
		return 0;
	} finally {
		await lines.return?.();
	}
}
