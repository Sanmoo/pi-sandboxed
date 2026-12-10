// An in-memory double of the AWS clients the lambda-microvm adapter uses, with a `fetch` standing in for the MicroVMs'
// endpoints (Seam 1: no network, no Docker). A build succeeds at once and keeps the zip it was given; a "MicroVM" is a
// temporary directory standing in for its `/`, and its endpoint serves the runner's API (exec, send, receive) with
// commands run on the host by bash, so they must use paths relative to their cwd to stay inside it (as with the
// temp-dir adapter). A MicroVM counts the time it runs, by `Date.now`, as the runner does through its hooks. The Price
// List API answers with the us-east-1 list prices of spike #60, for both architectures. An image version keeps the CPU
// configuration and resources it was built with and returns them when looked up; it has a state (a test may set one still
// building) and when it was created. Every client call is recorded in `calls`.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { CreateMicrovmImageRequest, UpdateMicrovmImageRequest } from "@aws-sdk/client-lambda-microvms";
import type { LambdaMicrovmClients } from "../../src/adapters/lambda-microvm.ts";
import { tempDir } from "./temp.ts";

const ACCOUNT = "123456789012";
const BASE_IMAGE_ARN = "arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1";

/** The service's error for a missing image or MicroVM. */
export const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { name: "ResourceNotFoundException" });

export interface MemoryImage {
	imageArn: string;
	name: string;
	tags: Record<string, string>;
	versions: { version: string; zip: Buffer; input: CreateMicrovmImageRequest | UpdateMicrovmImageRequest; state: string; createdAt: Date }[];
	/** Versions built so far, deleted ones included: a version number is never reused. */
	built: number;
}

export interface MemoryVm {
	id: string;
	imageArn: string;
	/** The image version it was run from. */
	imageVersion: string;
	state: string;
	/** Host directory standing in for the MicroVM's `/`. */
	root: string;
	/** Without a scheme, as the service gives it. */
	endpoint: string;
	/** Proxy auth tokens created for it. */
	proxyTokens: Set<string>;
	startedAt: Date;
	maximumDurationInSeconds?: number;
	/** What the runner's `/usage` counts: seconds on until `since` (when running), starts and suspends. */
	usage: { seconds: number; since?: number; starts: number; suspends: number };
}

/** us-east-1 list prices (spike #60), by Price List API `group`. */
const PRICES: Record<string, string> = {
	"AWS-Lambda-MicroVM-vCPU-Second-ARM": "0.0000276944",
	"AWS-Lambda-MicroVM-Memory-GB-Second-ARM": "0.0000036667",
	"AWS-Lambda-MicroVM-vCPU-Second": "0.0000326557",
	"AWS-Lambda-MicroVM-Memory-GB-Second": "0.0000043235",
	"AWS-Lambda-MicroVM-Snapshot-Read-GB": "0.0015467699",
	"AWS-Lambda-MicroVM-Snapshot-Write-GB": "0.0037977138",
};

export function lambdaMicrovmsMemoryDouble({
	pricingDenied = false,
	imageSettingsHidden = false,
	imageVersionDeleteDenied = false,
	imageVersionListDenied = false,
}: {
	pricingDenied?: boolean;
	/** The image version lookup leaves out the CPU configuration and resources, as a service answer might. */
	imageSettingsHidden?: boolean;
	/** The credentials lack lambda:DeleteMicrovmImageVersion, as those of a setup older than #87. */
	imageVersionDeleteDenied?: boolean;
	/** The credentials lack lambda:ListMicrovmImageVersions, as those of a setup older than #87. */
	imageVersionListDenied?: boolean;
} = {}) {
	const objects = new Map<string, Buffer>();
	const images = new Map<string, MemoryImage>();
	const vms = new Map<string, MemoryVm>();
	const calls: [method: string, input: unknown][] = [];
	/** Tests replace these to script the service. */
	const hooks = { startedAt: () => new Date() };
	/** Every request to a running MicroVM's runner, as `METHOD /path`, with when it came. */
	const requests: { id: string; route: string; at: number }[] = [];
	let next = 0;

	const image = (identifier: string) => {
		const found = [...images.values()].find((i) => i.name === identifier || i.imageArn === identifier);
		if (!found) throw notFound(`image ${identifier}`);
		return found;
	};
	const vm = (id: string) => {
		const found = vms.get(id);
		if (!found) throw notFound(`MicroVM ${id}`);
		return found;
	};
	const zipOf = (uri: string | undefined) => {
		const zip = objects.get(uri?.replace(/^s3:\/\/[^/]+\//, "") ?? "");
		if (!zip) throw Object.assign(new Error(`${uri} is not in the bucket`), { name: "ValidationException" });
		return zip;
	};
	const latestActive = (i: MemoryImage) => i.versions.findLast((v) => v.state === "SUCCESSFUL");
	const newVersion = (i: MemoryImage, input: CreateMicrovmImageRequest | UpdateMicrovmImageRequest) => {
		const version = { version: `${++i.built}.0`, zip: zipOf(input.codeArtifact?.uri), input, state: "SUCCESSFUL", createdAt: new Date() };
		i.versions.push(version);
		return version.version;
	};
	const hostPath = (id: string, path: string) => join(vm(id).root, path);
	/** The service's rule, found building the first real image through pi-sbx (#91). */
	const requireReadyHook = ({ hooks }: CreateMicrovmImageRequest | UpdateMicrovmImageRequest) => {
		const lifecycle = Object.values(hooks?.microvmHooks ?? {}).includes("ENABLED");
		if (lifecycle && hooks?.microvmImageHooks?.ready !== "ENABLED") {
			throw Object.assign(new Error("The ready (/ready) MicroVM image hook must be enabled when any MicroVM lifecycle hook (run, resume, suspend, or terminate) is enabled"), { name: "ValidationException" });
		}
	};

	const microvms: LambdaMicrovmClients["microvms"] = {
		async listManagedMicrovmImages() {
			return { items: [{ imageArn: "arn:aws:lambda:us-east-1:aws:microvm-image:other-1" }, { imageArn: BASE_IMAGE_ARN }] };
		},
		async listMicrovmImages({ nameFilter = "" }) {
			const items = [...images.values()].filter((i) => i.name.includes(nameFilter));
			return { items: items.map((i) => ({ imageArn: i.imageArn, name: i.name, latestActiveImageVersion: latestActive(i)?.version })) };
		},
		async createMicrovmImage(input) {
			// The service's limit, found building the first real image (#88).
			if (input.name!.length > 64) throw Object.assign(new Error(`Value '${input.name}' at 'name' failed to satisfy constraint: Member must have length less than or equal to 64`), { name: "ValidationException" });
			requireReadyHook(input);
			const imageArn = `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:${input.name}`;
			const created: MemoryImage = { imageArn, name: input.name!, tags: input.tags ?? {}, versions: [], built: 0 };
			const imageVersion = newVersion(created, input);
			images.set(input.name!, created);
			return { imageArn, imageVersion };
		},
		async updateMicrovmImage(input) {
			const found = image(input.imageIdentifier!);
			requireReadyHook(input);
			return { imageArn: found.imageArn, imageVersion: newVersion(found, input) };
		},
		async getMicrovmImageVersion({ imageIdentifier, imageVersion }) {
			calls.push(["getMicrovmImageVersion", { imageIdentifier, imageVersion }]);
			const { imageArn, versions } = image(imageIdentifier!);
			const found = versions.find((v) => v.version === imageVersion);
			if (!found) throw notFound(`version ${imageVersion} of image ${imageIdentifier}`);
			const { cpuConfigurations, resources } = found.input;
			return { imageArn, imageVersion, state: found.state, ...(imageSettingsHidden ? {} : { cpuConfigurations, resources }) };
		},
		async runMicrovm({ imageIdentifier, maximumDurationInSeconds }) {
			// Unlike the image calls, RunMicrovm takes no name (#91).
			if (!imageIdentifier?.startsWith("arn:")) throw Object.assign(new Error("Malformed ARN - doesn't start with 'arn:'"), { name: "ValidationException" });
			const found = image(imageIdentifier!);
			const active = latestActive(found);
			if (!active) throw Object.assign(new Error(`image ${imageIdentifier} has no active version`), { name: "ValidationException" });
			const id = `microvm-${++next}`;
			const root = tempDir("lm-microvm");
			// The adapter's layer creates the workspace in the image.
			mkdirSync(join(root, "workspace"));
			const usage = { seconds: 0, since: Date.now(), starts: 1, suspends: 0 };
			vms.set(id, { id, imageArn: found.imageArn, imageVersion: active.version, state: "RUNNING", root, endpoint: `${id}.lambda-microvms.test`, proxyTokens: new Set(), startedAt: hooks.startedAt(), maximumDurationInSeconds, usage });
			return { microvmId: id };
		},
		async getMicrovm({ microvmIdentifier }) {
			const { id, imageArn, imageVersion, state, endpoint, startedAt, maximumDurationInSeconds } = vm(microvmIdentifier!);
			return { microvmId: id, imageArn, imageVersion, state, endpoint, startedAt, maximumDurationInSeconds };
		},
		async createMicrovmAuthToken({ microvmIdentifier }) {
			const { proxyTokens } = vm(microvmIdentifier!);
			const token = `proxy-${proxyTokens.size + 1}`;
			proxyTokens.add(token);
			return { authToken: { "X-aws-proxy-auth": token } };
		},
		async suspendMicrovm({ microvmIdentifier }) {
			const found = vm(microvmIdentifier!);
			const { usage } = found;
			if (usage.since !== undefined) Object.assign(usage, { seconds: usage.seconds + (Date.now() - usage.since) / 1000, since: undefined, suspends: usage.suspends + 1 });
			found.state = "SUSPENDED";
			return {};
		},
		async resumeMicrovm({ microvmIdentifier }) {
			const found = vm(microvmIdentifier!);
			if (found.usage.since === undefined) Object.assign(found.usage, { since: Date.now(), starts: found.usage.starts + 1 });
			found.state = "RUNNING";
			return {};
		},
		async terminateMicrovm({ microvmIdentifier }) {
			vm(microvmIdentifier!).state = "TERMINATED";
			return {};
		},
		async listMicrovms({ imageIdentifier }) {
			const { imageArn } = image(imageIdentifier!);
			const items = [...vms.values()].filter((v) => v.imageArn === imageArn);
			return { items: items.map((v) => ({ microvmId: v.id, state: v.state, imageArn: v.imageArn, imageVersion: v.imageVersion })) };
		},
		async listMicrovmImageVersions({ imageIdentifier }) {
			if (imageVersionListDenied) throw Object.assign(new Error("not authorized to perform: lambda:ListMicrovmImageVersions"), { name: "AccessDeniedException" });
			const { imageArn, versions } = image(imageIdentifier!);
			return { items: versions.map(({ version, state, createdAt }) => ({ imageArn, imageVersion: version, state, createdAt })) };
		},
		// shortcut: whether the service refuses to delete an image a suspended MicroVM came from is unverified (#87); the
		// double deletes it, which the adapter never asks while one exists.
		async deleteMicrovmImage({ imageIdentifier }) {
			images.delete(image(imageIdentifier!).name);
			return {};
		},
		async deleteMicrovmImageVersion({ imageIdentifier, imageVersion }) {
			if (imageVersionDeleteDenied) throw Object.assign(new Error("not authorized to perform: lambda:DeleteMicrovmImageVersion"), { name: "AccessDeniedException" });
			const found = image(imageIdentifier!);
			const index = found.versions.findIndex((v) => v.version === imageVersion);
			if (index < 0) throw notFound(`version ${imageVersion} of image ${imageIdentifier}`);
			found.versions.splice(index, 1);
			return {};
		},
	};

	const clients: LambdaMicrovmClients = {
		s3: {
			async putObject({ Key, Body }) {
				calls.push(["putObject", { Key }]);
				objects.set(Key!, Buffer.from(Body as Uint8Array));
				return {};
			},
			async deleteObject({ Key }) {
				calls.push(["deleteObject", { Key }]);
				objects.delete(Key!);
				return {};
			},
		},
		pricing: {
			async getProducts(input) {
				calls.push(["getProducts", input]);
				if (pricingDenied) throw Object.assign(new Error("not authorized to perform: pricing:GetProducts"), { name: "AccessDeniedException" });
				const filter = (field: string) => input.Filters?.find((f) => f.Field === field)?.Value;
				const price = input.ServiceCode === "AWSLambda" && filter("regionCode") === "us-east-1" ? PRICES[filter("group") ?? ""] : undefined;
				if (!price) return { PriceList: [] };
				const product = { product: { attributes: { group: filter("group") } }, terms: { OnDemand: { "SKU.TERM": { priceDimensions: { "SKU.TERM.RATE": { pricePerUnit: { USD: price } } } } } } };
				return { PriceList: [JSON.stringify(product)] };
			},
		},
		microvms: Object.fromEntries(
			Object.entries(microvms).map(([method, call]) => [
				method,
				(input: never) => {
					calls.push([method, input]);
					return (call as (input: never) => Promise<unknown>)(input);
				},
			]),
		) as unknown as typeof microvms,
	};

	/** The runner's API at each MicroVM's endpoint; a MicroVM that is not running cannot be reached. */
	const fetch = (async (input: string | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const found = [...vms.values()].find((v) => url.host === v.endpoint);
		if (!found || found.state !== "RUNNING") throw new TypeError(`fetch failed: ${url.host} is ${found?.state ?? "unknown"}`);
		const headers = new Headers(init.headers);
		// The service's endpoint lets through only requests carrying a token it issued for this MicroVM.
		if (!found.proxyTokens.has(headers.get("X-aws-proxy-auth") ?? "")) {
			return new Response("unauthorized\n", { status: 401 });
		}
		const path = (sandboxPath: string) => join(found.root, sandboxPath);
		const where = url.searchParams.get("path") ?? "";
		const route = `${init.method ?? "GET"} ${url.pathname}`;
		requests.push({ id: found.id, route, at: Date.now() });
		switch (route) {
			case "GET /health":
				return new Response("ok\n");
			case "GET /usage": {
				const { seconds, since, starts, suspends } = found.usage;
				return Response.json({ seconds: seconds + (since === undefined ? 0 : (Date.now() - since) / 1000), starts, suspends });
			}
			case "POST /exec":
				return exec(JSON.parse(await new Response(init.body).text()), path, init.signal ?? undefined);
			case "POST /send":
				return send(Readable.fromWeb(init.body as WebReadableStream), path(where));
			case "GET /receive":
				return receive(path(where));
			default:
				return new Response(`no route ${url.pathname}\n`, { status: 404 });
		}
	}) as typeof globalThis.fetch;

	return { clients, fetch, objects, images, vms, calls, requests, hooks, hostPath };
}

/** Runs the command like the runner: bash in its own process group, answering output frames then the exit code. */
function exec(
	{ command, env = {}, cwd }: { command: string; env?: Record<string, string>; cwd: string },
	path: (sandboxPath: string) => string,
	signal?: AbortSignal,
) {
	const child = spawn("bash", ["-c", command], {
		cwd: path(cwd),
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const frame = (kind: string, payload: Buffer) => {
				const head = Buffer.alloc(5);
				head.write(kind);
				head.writeUInt32BE(payload.length, 1);
				controller.enqueue(Buffer.concat([head, payload]));
			};
			child.stdout.on("data", (d: Buffer) => frame("o", d));
			child.stderr.on("data", (d: Buffer) => frame("o", d));
			child.on("close", (code) => {
				if (signal?.aborted) return;
				frame("x", Buffer.from(JSON.stringify(code)));
				controller.close();
			});
			signal?.addEventListener("abort", () => {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch {}
				controller.error(signal.reason);
			});
		},
	});
	return new Response(body);
}

async function send(tar: Readable, dir: string) {
	// Drain the body: tar stops at the end-of-archive marker, possibly before the stream ends.
	const child = spawn("sh", ["-c", 'mkdir -p "$1" && tar -x -C "$1" -f - && cat >/dev/null', "sh", dir], { stdio: ["pipe", "ignore", "pipe"] });
	let errors = "";
	child.stderr.on("data", (d) => (errors += d));
	const [[code]] = await Promise.all([once(child, "close"), pipeline(tar, child.stdin).catch(() => {})]);
	return code === 0 ? new Response(null, { status: 204 }) : new Response(`tar -x exited with ${code}: ${errors.trim()}\n`, { status: 500 });
}

function receive(source: string) {
	if (!existsSync(source)) return new Response(`${source}: no such file or directory\n`, { status: 404 });
	const child = spawn("tar", ["-c", "-C", dirname(source), "-f", "-", "--", basename(source)], { stdio: ["ignore", "pipe", "ignore"] });
	return new Response(Readable.toWeb(child.stdout) as ReadableStream);
}
