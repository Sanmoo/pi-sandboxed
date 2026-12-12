// The `lambda-microvm` Sandbox adapter: a Sandbox is an AWS Lambda MicroVM (ADR-0008) built from the Sandbox
// environment plus the adapter's layer, which makes the Python runner (ADR-0009) its ENTRYPOINT. Every exec, send and
// receive is a request to that runner through the MicroVM's endpoint, which authenticates it by its
// CreateMicrovmAuthToken token (spec #35): the runner trusts what the endpoint lets through. AWS credentials come from
// the SDK's default chain on the host and never enter the Sandbox.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import type {
	CreateMicrovmAuthTokenRequest,
	CreateMicrovmImageRequest,
	DeleteMicrovmImageInput,
	DeleteMicrovmImageVersionInput,
	GetMicrovmImageVersionInput,
	GetMicrovmRequest,
	ListManagedMicrovmImagesInput,
	ListMicrovmImagesRequest,
	ListMicrovmImageVersionsInput,
	ListMicrovmsRequest,
	ResumeMicrovmRequest,
	RunMicrovmRequest,
	SuspendMicrovmRequest,
	TerminateMicrovmRequest,
	UpdateMicrovmImageRequest,
} from "@aws-sdk/client-lambda-microvms";
import type { GetProductsRequest, GetProductsResponse } from "@aws-sdk/client-pricing";
import type { DeleteObjectRequest, PutObjectCommandInput } from "@aws-sdk/client-s3";
import { ARCHITECTURES, BASELINE_MIB, CostEstimateNotPermittedError, DEFAULT_IMAGE, type ImageSettings, MEMORY_SIZES, type SandboxAdapter, type SandboxInfo, type UnusedImage } from "../adapter.ts";
import { configDir, type LambdaMicrovmConfig, readConfig } from "../config.ts";
import { DEFAULT_IDLE_STOP_MINUTES, WORKSPACE } from "../sandbox.ts";
import { zip } from "../zip.ts";
import { ADAPTER_LABEL } from "./docker.ts";

/** The runner's source, shipped in the package and copied into every image. */
export const RUNNER_SOURCE = fileURLToPath(new URL("./lambda-microvm-runner.py", import.meta.url));
/** Port of the runner's API (exec, send, receive). */
export const RUNNER_PORT = 8080;
/** Port of the runner's MicroVM lifecycle hooks. */
export const HOOKS_PORT = 9000;
/** Images are named `pi-sbx-<Environment key>`, its hash shortened; `list` finds the adapter's MicroVMs through them. */
export const IMAGE_PREFIX = "pi-sbx-";
const IMAGE_HASH_CHARS = 24;
/** Reserved path in the build zip for the adapter's files. */
const RUNNER_DIR = ".pi-sbx-runner";
const RUNNER_PATH = `/${RUNNER_DIR}/runner.py`;
/** The service's cap on a MicroVM's life; it counts suspended time too (ADR-0008). */
const MAXIMUM_DURATION_SECONDS = 8 * 60 * 60;
/** How long a suspended MicroVM is kept before the service terminates it: as long as it may live anyway. */
const SUSPENDED_DURATION_SECONDS = MAXIMUM_DURATION_SECONDS;
/** The service's managed base image the build runs on; its default version (4.2 in 2026-12) serves both architectures (ADR-0012). */
const BASE_IMAGE = /:al2023-1$/;
const BUILD_POLL_MS = 5_000;
/** A build takes about 100 s (spike #60); this bounds a stuck one. */
const BUILD_TIMEOUT_MS = 15 * 60_000;
/** The service caps auth tokens at an hour; a new one is fetched a while before that. */
const TOKEN_MINUTES = 60;
const TOKEN_REFRESH_MS = 50 * 60_000;
type Architecture = ImageSettings["architecture"];
/** The service's `cpuConfigurations` architectures. */
const CPU_ARCHITECTURES: Record<string, Architecture> = { ARM_64: "arm64", X86_64: "x86_64" };
// A MicroVM is billed for its baseline memory plus 1 vCPU per BASELINE_MIB of it (ADR-0008: $0.126/h on arm64 in us-east-1 for 2048 MiB).
// shortcut: a snapshot is billed by the memory and disk it holds, which no API gives; the baseline memory stands in for
// it, and snapshot storage (about $0.0001/GB-hour) is left out. Upgrade if estimates drift from the bill.
/** The Price List API is served from us-east-1 only (among a few), whatever region the MicroVMs run in. */
const PRICING_REGION = "us-east-1";
/** keepAlive pings per idle interval: a ping every 60 s kept a 120 s idle policy from suspending (spike #60). */
const PINGS_PER_IDLE_INTERVAL = 5;
const GONE_STATES = ["TERMINATING", "TERMINATED"];
const STOPPED_STATES = ["SUSPENDED"];
/** Image versions still building; their image's session is waiting for them. */
const BUILDING_STATES = ["PENDING", "IN_PROGRESS"];
const DELETED_VERSION_STATES = ["DELETING", "DELETED"];

/** The part of `@aws-sdk/client-lambda-microvms`' `LambdaMicrovms` this adapter uses (tests pass a double). */
export interface MicrovmsClient {
	listManagedMicrovmImages(input: ListManagedMicrovmImagesInput): Promise<{ items?: { imageArn?: string }[]; nextToken?: string }>;
	listMicrovmImages(input: ListMicrovmImagesRequest): Promise<{
		items?: { imageArn?: string; name?: string; latestActiveImageVersion?: string }[];
		nextToken?: string;
	}>;
	createMicrovmImage(input: CreateMicrovmImageRequest): Promise<{ imageArn?: string; imageVersion?: string }>;
	updateMicrovmImage(input: UpdateMicrovmImageRequest): Promise<{ imageArn?: string; imageVersion?: string }>;
	getMicrovmImageVersion(input: GetMicrovmImageVersionInput): Promise<{
		state?: string;
		stateReason?: string;
		cpuConfigurations?: { architecture?: string }[];
		resources?: { minimumMemoryInMiB?: number }[];
	}>;
	runMicrovm(input: RunMicrovmRequest): Promise<{ microvmId?: string }>;
	getMicrovm(input: GetMicrovmRequest): Promise<{
		state?: string;
		endpoint?: string;
		imageArn?: string;
		imageVersion?: string;
		startedAt?: Date;
		maximumDurationInSeconds?: number;
	}>;
	createMicrovmAuthToken(input: CreateMicrovmAuthTokenRequest): Promise<{ authToken?: Record<string, string> }>;
	suspendMicrovm(input: SuspendMicrovmRequest): Promise<unknown>;
	resumeMicrovm(input: ResumeMicrovmRequest): Promise<unknown>;
	terminateMicrovm(input: TerminateMicrovmRequest): Promise<unknown>;
	listMicrovms(input: ListMicrovmsRequest): Promise<{ items?: { microvmId?: string; state?: string; imageVersion?: string }[]; nextToken?: string }>;
	listMicrovmImageVersions(input: ListMicrovmImageVersionsInput): Promise<{
		items?: { imageVersion?: string; state?: string; createdAt?: Date }[];
		nextToken?: string;
	}>;
	deleteMicrovmImage(input: DeleteMicrovmImageInput): Promise<unknown>;
	deleteMicrovmImageVersion(input: DeleteMicrovmImageVersionInput): Promise<unknown>;
}

/** The part of `@aws-sdk/client-s3`'s `S3` this adapter uses. */
export interface S3Client {
	putObject(input: PutObjectCommandInput): Promise<unknown>;
	deleteObject(input: DeleteObjectRequest): Promise<unknown>;
}

/** The part of `@aws-sdk/client-pricing`'s `Pricing` this adapter uses. */
export interface PricingClient {
	getProducts(input: GetProductsRequest): Promise<Pick<GetProductsResponse, "PriceList">>;
}

export interface LambdaMicrovmClients {
	microvms: MicrovmsClient;
	s3: S3Client;
	pricing: PricingClient;
}

export interface LambdaMicrovmAdapterOptions {
	/** The user's config block, read on each use (it may not exist when the adapter is registered); defaults to the user config's. */
	config?: () => LambdaMicrovmConfig;
	/** Defaults to the AWS SDK clients, loaded on first use so other adapters never pay for them. */
	clients?: LambdaMicrovmClients;
	/** Prefix of image names; tests give each run its own, so `list` only sees that run's MicroVMs. */
	imagePrefix?: string;
	/** Reaches the runners through the MicroVMs' endpoints; defaults to the global fetch. */
	fetch?: typeof globalThis.fetch;
}

/** The user config's `lambdaMicrovm` block; without it the adapter cannot run, and the error names the setup command. */
export function lambdaMicrovmConfig(): LambdaMicrovmConfig {
	const config = readConfig().lambdaMicrovm;
	if (!config) throw new Error(`the lambda-microvm adapter is not set up (no "lambdaMicrovm" in ${join(configDir(), "config.json")}): run pi-sbx lambda-microvm-setup`);
	return config;
}

/**
 * The adapter's layer, appended to the environment's Dockerfile: whatever the image's USER, ENTRYPOINT or CMD, the
 * runner is PID 1 and runs as root. Without python3 the runner, and so the exec-based Contract check, could never
 * start, so the build itself fails naming it.
 */
const LAYER = `
# pi-sandboxed lambda-microvm layer
USER root
COPY ${RUNNER_DIR}/runner.py ${RUNNER_PATH}
RUN command -v python3 >/dev/null 2>&1 || { echo "the Sandbox environment does not meet the lambda-microvm Contract; missing: python3" >&2; exit 1; }; mkdir -p ${WORKSPACE}
ENTRYPOINT ["python3", "${RUNNER_PATH}"]
CMD []
`;

/** The build zip: the environment directory only, with the layer appended to its Dockerfile, plus the runner. */
export function buildContext(dir: string): Buffer {
	const files = readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
		.filter((path) => path.split(sep)[0] !== RUNNER_DIR)
		.sort();
	const entries = files.map((path) => {
		const full = join(dir, path);
		const data = path === "Dockerfile" ? Buffer.from(`${readFileSync(full, "utf8").trimEnd()}\n${LAYER}`) : readFileSync(full);
		return { path: path.split(sep).join("/"), data, mode: statSync(full).mode & 0o777 };
	});
	entries.push({ path: `${RUNNER_DIR}/runner.py`, data: readFileSync(RUNNER_SOURCE), mode: 0o755 });
	return zip(entries);
}

export function createLambdaMicrovmAdapter({
	config = lambdaMicrovmConfig,
	clients: injected,
	imagePrefix = IMAGE_PREFIX,
	fetch = globalThis.fetch,
}: LambdaMicrovmAdapterOptions = {}): SandboxAdapter {
	let loaded: Promise<LambdaMicrovmClients> | undefined;
	const clients = () => {
		if (injected) return Promise.resolve(injected);
		const { region } = config();
		// A failed load is forgotten, so the next call tries again.
		return (loaded ??= Promise.all([import("@aws-sdk/client-lambda-microvms"), import("@aws-sdk/client-s3"), import("@aws-sdk/client-pricing")])
			.then(([{ LambdaMicrovms }, { S3 }, { Pricing }]) => ({
				microvms: new LambdaMicrovms({ region }),
				s3: new S3({ region }),
				pricing: new Pricing({ region: PRICING_REGION }),
			}))
			.catch((error) => {
				loaded = undefined;
				throw error;
			}));
	};
	const microvms = async () => (await clients()).microvms;

	/** Every item of a paginated list call. */
	async function* paginate<T>(page: (nextToken?: string) => Promise<{ items?: T[]; nextToken?: string }>) {
		let nextToken: string | undefined;
		do {
			const result = await page(nextToken);
			yield* result.items ?? [];
			nextToken = result.nextToken;
		} while (nextToken);
	}
	/** The adapter's images (name starting with the prefix; the service's filter is "contains"). */
	const ownImages = async function* (nameFilter = imagePrefix) {
		const client = await microvms();
		for await (const image of paginate((nextToken) => client.listMicrovmImages({ nameFilter, nextToken }))) {
			if (image.name?.startsWith(imagePrefix)) yield image;
		}
	};
	/** The adapter's image named exactly `name`, if any. */
	const imageNamed = async (name: string) => {
		for await (const image of ownImages(name)) if (image.name === name) return image;
	};
	/** AWS call `action`, its AccessDenied turned into an error naming the permission and the setup command. */
	const permitted = async <T>(action: string, call: () => Promise<T>) => {
		try {
			return await call();
		} catch (error) {
			if ((error as Error).name === "AccessDeniedException") throw new Error(`the AWS credentials need the lambda:${action} permission; run pi-sbx lambda-microvm-setup`);
			throw error;
		}
	};
	/**
	 * The Unused images among `image` and its versions, the MicroVMs in `removing` counted as gone: the whole image when
	 * no MicroVM uses it and no version is building, else each older version no MicroVM uses that is not building.
	 */
	const unusedOf = async (image: { imageArn?: string; name?: string; latestActiveImageVersion?: string }, removing: Set<string>): Promise<UnusedImage[]> => {
		const client = await microvms();
		const name = image.name!;
		const used = new Set<string | undefined>();
		for await (const { microvmId = "", state = "", imageVersion } of paginate((nextToken) => client.listMicrovms({ imageIdentifier: image.imageArn, nextToken }))) {
			if (!GONE_STATES.includes(state) && !removing.has(microvmId)) used.add(imageVersion);
		}
		const versions = [];
		for await (const version of paginate((nextToken) => permitted("ListMicrovmImageVersions", () => client.listMicrovmImageVersions({ imageIdentifier: image.imageArn, nextToken })))) {
			if (!DELETED_VERSION_STATES.includes(version.state ?? "")) versions.push(version);
		}
		const building = (v: { state?: string }) => BUILDING_STATES.includes(v.state ?? "");
		if (used.size === 0 && !versions.some(building)) {
			const builtAt = versions.map((v) => v.createdAt).filter((d) => d !== undefined).sort((a, b) => a.getTime() - b.getTime()).at(-1);
			return [{ ref: name, name, builtAt }];
		}
		// A MicroVM whose version is not known might be using any of them.
		if (used.has(undefined)) return [];
		return versions
			.filter((v) => !used.has(v.imageVersion) && v.imageVersion !== image.latestActiveImageVersion && !building(v))
			.map((v) => ({ ref: `${name}:${v.imageVersion}`, name: `${name} version ${v.imageVersion}`, builtAt: v.createdAt }));
	};
	const baseImageArn = async () => {
		const client = await microvms();
		const arns: string[] = [];
		for await (const { imageArn = "" } of paginate((nextToken) => client.listManagedMicrovmImages({ nextToken }))) {
			if (BASE_IMAGE.test(imageArn)) return imageArn;
			arns.push(imageArn);
		}
		throw new Error(`no managed MicroVM base image matches ${BASE_IMAGE}; the service offers: ${arns.join(", ") || "none"}`);
	};

	/** The list price (USD) of a Price List API `group` of Lambda in the configured region. */
	const listPrice = async (group: string) => {
		const { region } = config();
		const Filters = [
			{ Type: "TERM_MATCH" as const, Field: "regionCode", Value: region },
			{ Type: "TERM_MATCH" as const, Field: "group", Value: group },
		];
		let PriceList;
		try {
			({ PriceList } = await (await clients()).pricing.getProducts({ ServiceCode: "AWSLambda", Filters }));
		} catch (error) {
			if ((error as Error).name === "AccessDeniedException") {
				throw new CostEstimateNotPermittedError("pricing:GetProducts", "the AWS credentials need the pricing:GetProducts permission (see the lambda-microvm-setup policy)");
			}
			throw error;
		}
		for (const item of (PriceList ?? []) as unknown as string[]) {
			const { terms } = JSON.parse(String(item)) as { terms?: { OnDemand?: Record<string, { priceDimensions?: Record<string, { pricePerUnit?: { USD?: string } }> }> } };
			for (const offer of Object.values(terms?.OnDemand ?? {})) {
				for (const dimension of Object.values(offer.priceDimensions ?? {})) if (dimension.pricePerUnit?.USD) return Number(dimension.pricePerUnit.USD);
			}
		}
		throw new Error(`the Price List API has no price for ${group} in ${region}`);
	};
	/** `get(key)`'s promise, kept per key once made; a failure is forgotten, so the next call asks again. */
	const memoize = <K, V>(get: (key: K) => Promise<V>) => {
		const cache = new Map<K, Promise<V>>();
		return (key: K) => {
			let cached = cache.get(key);
			if (!cached) {
				cached = get(key);
				cache.set(key, cached);
				cached.catch(() => cache.delete(key));
			}
			return cached;
		};
	};
	// The `group` names of the AWSLambda offer file (checked against its us-east-1 edition, 2026-12).
	const listPrices = (groups: string[]) => Promise.all(groups.map((group) => listPrice(`AWS-Lambda-MicroVM-${group}`)));
	/** The snapshot read and write prices, the same for every architecture. */
	const snapshotPrices = memoize(() => listPrices(["Snapshot-Read-GB", "Snapshot-Write-GB"]));
	/** An architecture's vCPU-second and GB-second prices. */
	const computePrices = memoize((architecture: Architecture) => {
		const arm = architecture === "x86_64" ? "" : "-ARM";
		return listPrices([`vCPU-Second${arm}`, `Memory-GB-Second${arm}`]);
	});
	/**
	 * MicroVM `id`'s image settings, from its image version, else from its image's name, which ends with the Environment
	 * key's `-<architecture>-<memoryMiB>`; one named before #88/#89 has the defaults. They never change for a MicroVM.
	 */
	const imageSettingsOf = memoize(async (id: string): Promise<ImageSettings> => {
		const client = await microvms();
		const { imageArn = "", imageVersion } = await client.getMicrovm({ microvmIdentifier: id });
		const version = await client.getMicrovmImageVersion({ imageIdentifier: imageArn, imageVersion }).catch(() => undefined);
		const [, nameArchitecture, nameMemory] = /-(arm64|x86_64)(?:-(\d+))?$/.exec(imageArn) ?? [];
		const versionMemory = version?.resources?.[0]?.minimumMemoryInMiB;
		const architecture = CPU_ARCHITECTURES[version?.cpuConfigurations?.[0]?.architecture ?? ""] ?? ARCHITECTURES.find((a) => a === nameArchitecture);
		const memoryMiB = MEMORY_SIZES.find((size) => size === (versionMemory ?? Number(nameMemory)));
		return { architecture: architecture ?? DEFAULT_IMAGE.architecture, memoryMiB: memoryMiB ?? DEFAULT_IMAGE.memoryMiB };
	});

	/** Endpoint and request headers of each MicroVM, with the time its auth token is renewed. */
	const connections = new Map<string, Promise<{ base: string; headers: Record<string, string>; renewAt: number }>>();
	const lookup = async (id: string) => {
		const client = await microvms();
		const { endpoint } = await client.getMicrovm({ microvmIdentifier: id });
		if (!endpoint) throw new Error(`MicroVM ${id} has no endpoint`);
		const { authToken = {} } = await client.createMicrovmAuthToken({
			microvmIdentifier: id,
			expirationInMinutes: TOKEN_MINUTES,
			allowedPorts: [{ port: RUNNER_PORT }],
		});
		// shortcut: which part of the request selects port 8080 on the endpoint was not recorded by spike #60; a plain
		// https://<endpoint> is assumed (doubles give a full http:// URL). Verify on first real use.
		const base = /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`;
		return { base, headers: authToken, renewAt: Date.now() + TOKEN_REFRESH_MS };
	};
	const connection = async (id: string) => {
		const cached = await connections.get(id)?.catch(() => undefined);
		if (cached && Date.now() < cached.renewAt) return cached;
		const fresh = lookup(id);
		connections.set(id, fresh);
		// A failed lookup is forgotten, so the next request tries again.
		fresh.catch(() => connections.delete(id));
		return fresh;
	};
	/** A request to the runner of MicroVM `id`; rejects unless it answers 2xx. */
	const request = async (id: string, path: string, init: RequestInit = {}) => {
		const { base, headers } = await connection(id);
		const response = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
		if (!response.ok) {
			throw new Error(`lambda-microvm runner in MicroVM ${id} answered ${path.split("?")[0]} with HTTP ${response.status}: ${(await response.text()).trim()}`);
		}
		return response;
	};

	return {
		name: "lambda-microvm",
		contract: ["python3"],

		async ensureImage(environment, key, log, { rebuild = false, image: { architecture, memoryMiB } = DEFAULT_IMAGE } = {}) {
			const { bucket, buildRoleArn } = config();
			const client = await microvms();
			// The service caps image names at 64 characters (#88): 96 bits of the hash still tell environments apart.
			const name = `${imagePrefix}${key.replace(/^[0-9a-f]{64}/, (hash) => hash.slice(0, IMAGE_HASH_CHARS))}`;
			const existing = await imageNamed(name);
			// shortcut: an image another session is still building is built again (a new version) instead of awaited; poll its
			// in-progress version instead if concurrent first sessions on one Environment key become common.
			if (existing?.latestActiveImageVersion && !rebuild) return name;

			log(`building image ${name} from ${environment.dir}${rebuild ? " (rebuild)" : ""}`);
			const objectKey = `${name}-${randomUUID()}.zip`;
			const { s3 } = await clients();
			await s3.putObject({ Bucket: bucket, Key: objectKey, Body: buildContext(environment.dir) });
			try {
				const build: Omit<UpdateMicrovmImageRequest, "imageIdentifier"> = {
					baseImageArn: await baseImageArn(),
					buildRoleArn,
					codeArtifact: { uri: `s3://${bucket}/${objectKey}` },
					cpuConfigurations: [{ architecture: architecture === "x86_64" ? "X86_64" : "ARM_64" }],
					resources: [{ minimumMemoryInMiB: memoryMiB }],
					// dockerd needs it. #35 lists it under RunMicrovm, but the SDK has it on the image only.
					additionalOsCapabilities: ["ALL"],
					// The service refuses lifecycle hooks without the ready image hook (#91); the runner answers it at once.
					hooks: {
						port: HOOKS_PORT,
						microvmHooks: { run: "ENABLED", suspend: "ENABLED", resume: "ENABLED" },
						microvmImageHooks: { ready: "ENABLED" },
					},
				};
				// A failed or rebuilt image gets a new version, so its MicroVMs stay listed under it.
				const { imageArn, imageVersion } = existing
					? await client.updateMicrovmImage({ ...build, imageIdentifier: existing.imageArn })
					: await client.createMicrovmImage({ ...build, name, tags: { [ADAPTER_LABEL]: "lambda-microvm" } });
				const deadline = Date.now() + BUILD_TIMEOUT_MS;
				let last: string | undefined;
				for (;;) {
					const { state, stateReason } = await client.getMicrovmImageVersion({ imageIdentifier: imageArn, imageVersion });
					if (state === "SUCCESSFUL") return name;
					if (state === "FAILED" || state?.startsWith("DELETE")) {
						throw new Error(`lambda-microvm image ${name} ${state}: ${stateReason ?? "no reason given"}`);
					}
					if (state !== last) log(`image ${name}: ${state}`);
					last = state;
					if (Date.now() > deadline) throw new Error(`lambda-microvm image ${name} did not finish within ${BUILD_TIMEOUT_MS / 60_000} minutes (still ${state})`);
					await new Promise((resolve) => setTimeout(resolve, BUILD_POLL_MS));
				}
			} finally {
				// The zip is only the build's input: no copy of the environment stays in the bucket.
				await s3.deleteObject({ Bucket: bucket, Key: objectKey });
			}
		},

		async create(image, idleStopMinutes = DEFAULT_IDLE_STOP_MINUTES) {
			// RunMicrovm takes only the image's ARN, not the name ensureImage returns (#91).
			const imageArn = (await imageNamed(image))?.imageArn;
			if (!imageArn) throw new Error(`lambda-microvm image ${image} not found`);
			const { microvmId } = await (await microvms()).runMicrovm({
				imageIdentifier: imageArn,
				maximumDurationInSeconds: MAXIMUM_DURATION_SECONDS,
				idlePolicy: {
					maxIdleDurationSeconds: Math.max(60, Math.round(idleStopMinutes * 60)),
					suspendedDurationSeconds: SUSPENDED_DURATION_SECONDS,
					// A suspended Sandbox is resumed by the session, not by a request: a stopped Sandbox cannot run commands.
					autoResumeEnabled: false,
				},
			});
			if (!microvmId) throw new Error("RunMicrovm returned no MicroVM id");
			return microvmId;
		},

		async stop(id) {
			await (await microvms()).suspendMicrovm({ microvmIdentifier: id });
		},

		async resume(id) {
			await (await microvms()).resumeMicrovm({ microvmIdentifier: id });
		},

		// The service suspends a MicroVM after its idle policy's time without ingress traffic, and a command that prints
		// nothing makes none: the session's pings keep it running, open exec or not.
		keepAlive(id, warn, idleStopMinutes = DEFAULT_IDLE_STOP_MINUTES) {
			const period = (idleStopMinutes * 60_000) / PINGS_PER_IDLE_INTERVAL;
			let released = false;
			let timer: NodeJS.Timeout | undefined;
			// The next ping is scheduled only once this one settles, so a slow one is never overlapped.
			const ping = async () => {
				try {
					await (await request(id, "/health")).arrayBuffer();
				} catch (error) {
					if (!released) warn(`pi-sbx · keepAlive of MicroVM ${id} failed, retrying in ${period / 1000}s: ${(error as Error).message}`);
				}
				if (released) return;
				timer = setTimeout(ping, period);
				timer.unref();
			};
			void ping();
			return () => {
				released = true;
				clearTimeout(timer);
			};
		},

		async destroy(id) {
			connections.delete(id);
			await (await microvms()).terminateMicrovm({ microvmIdentifier: id });
		},

		async exec(id, command, { cwd, env = {}, signal, onData }) {
			signal?.throwIfAborted();
			try {
				// Closing the request (the abort) makes the runner kill the command's process group.
				const response = await request(id, "/exec", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ command, env, cwd }),
					signal,
				});
				let exitCode: number | null | undefined;
				for await (const [kind, payload] of frames(response.body!)) {
					if (kind === "o") onData?.(payload);
					else if (kind === "x") exitCode = JSON.parse(payload.toString()) as number | null;
				}
				// A stream cut short (a suspended MicroVM, a lost connection) is not a result.
				if (exitCode === undefined) throw new Error(`command in MicroVM ${id} ended without an exit code`);
				return { exitCode };
			} catch (error) {
				signal?.throwIfAborted();
				throw error;
			}
		},

		async send(id, tar, destination) {
			// Read at once: Node discards the unread stdout of a child that exits (see the daytona adapter).
			const body = tar.pipe(new PassThrough());
			tar.on("error", (error) => body.destroy(error));
			await request(id, `/send?path=${encodeURIComponent(destination)}`, {
				method: "POST",
				body: Readable.toWeb(body) as ReadableStream,
				duplex: "half",
			} as RequestInit).catch((error) => {
				body.destroy();
				throw error;
			});
		},

		async endsAt(id) {
			// The service has no uptime figure: the cap counts from the start, suspended time included.
			const { startedAt, maximumDurationInSeconds = MAXIMUM_DURATION_SECONDS } = await (await microvms()).getMicrovm({ microvmIdentifier: id });
			return startedAt && new Date(new Date(startedAt).getTime() + maximumDurationInSeconds * 1000);
		},

		async receive(id, source) {
			const response = await request(id, `/receive?path=${encodeURIComponent(source)}`);
			return Readable.fromWeb(response.body! as WebReadableStream);
		},

		async costEstimate(id) {
			// Prices first: a missing permission is reported even while the MicroVM cannot be reached.
			const [snapshotRead, snapshotWrite] = await snapshotPrices(undefined);
			const { architecture, memoryMiB } = await imageSettingsOf(id);
			const [vcpuSecond, gbSecond] = await computePrices(architecture);
			// What the runner's hooks counted; a suspended MicroVM does not answer, and the last figure stays shown.
			const { seconds, starts, suspends } = (await (await request(id, "/usage")).json()) as { seconds: number; starts: number; suspends: number };
			const gb = memoryMiB / 1024;
			return seconds * ((memoryMiB / BASELINE_MIB) * vcpuSecond + gb * gbSecond) + gb * (starts * snapshotRead + suspends * snapshotWrite);
		},

		async list() {
			const client = await microvms();
			const sandboxes: SandboxInfo[] = [];
			for await (const image of ownImages()) {
				const items = paginate((nextToken) => client.listMicrovms({ imageIdentifier: image.imageArn, nextToken }));
				for await (const { microvmId, state = "" } of items) {
					// A terminated MicroVM is gone: the next use creates a new Sandbox. Unknown states count as running.
					if (!microvmId || GONE_STATES.includes(state)) continue;
					sandboxes.push({ id: microvmId, state: STOPPED_STATES.includes(state) ? "stopped" : "running" });
				}
			}
			return sandboxes;
		},

		async unusedImages(removing) {
			const unused: UnusedImage[] = [];
			for await (const image of ownImages()) unused.push(...(await unusedOf(image, new Set(removing))));
			return unused;
		},

		async deleteImage(ref) {
			const [name, imageVersion] = ref.split(":");
			const image = await imageNamed(name);
			if (!image) return "gone";
			// shortcut: a session between its ensureImage and its RunMicrovm uses an image no MicroVM shows yet, so it can
			// lose it in this window (and fails with "image not found" until a retry builds it again); add a lock if that
			// happens in practice.
			// A version of an image now unused as a whole is unused too.
			if (!(await unusedOf(image, new Set())).some((u) => u.ref === ref || u.ref === name)) return "in use";
			const client = await microvms();
			if (imageVersion) await permitted("DeleteMicrovmImageVersion", () => client.deleteMicrovmImageVersion({ imageIdentifier: image.imageArn, imageVersion }));
			else await permitted("DeleteMicrovmImage", () => client.deleteMicrovmImage({ imageIdentifier: image.imageArn }));
			return "deleted";
		},
	};
}

/** The runner's exec frames: a type byte, a 4-byte big-endian length, the payload. */
export async function* frames(body: AsyncIterable<Uint8Array>): AsyncGenerator<[string, Buffer]> {
	let pending = Buffer.alloc(0);
	for await (const chunk of body) {
		pending = Buffer.concat([pending, chunk]);
		while (pending.length >= 5) {
			const length = pending.readUInt32BE(1);
			if (pending.length < 5 + length) break;
			yield [String.fromCharCode(pending[0]), pending.subarray(5, 5 + length)];
			pending = pending.subarray(5 + length);
		}
	}
}
