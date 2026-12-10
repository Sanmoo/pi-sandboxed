// A double of the AWS clients the lambda-microvm adapter uses, backed by local Docker (Seam 2): the "build" takes the zip
// uploaded to the fake S3 bucket and runs `docker build` on it, a "MicroVM" is a container whose PID 1 is the runner,
// and its endpoint is the runner's published port. Its run hook is called, as the service does.
// Unlike the service, a suspend stops the container (files survive, processes do not).
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { CreateMicrovmImageRequest, UpdateMicrovmImageRequest } from "@aws-sdk/client-lambda-microvms";
import { HOOKS_PORT, type LambdaMicrovmClients, RUNNER_PORT } from "../../src/adapters/lambda-microvm.ts";
import { TEST_LABEL } from "./docker.ts";
import { notFound } from "./lambda-microvms-memory.ts";
import { tempDir } from "./temp.ts";

const BUILD_TAIL_LINES = 30;

interface Vm {
	id: string;
	container: string;
	imageArn: string;
	state: string;
	endpoint: string;
}
interface Version {
	version: string;
	state: "SUCCESSFUL" | "FAILED";
	stateReason?: string;
	dockerImage?: string;
}
interface Image {
	imageArn: string;
	name: string;
	versions: Version[];
	capabilities: string[];
}

const freePort = async () => {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	server.close();
	return port;
};

const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

/** Waits until `url` answers at all (any HTTP status), or gives up after 30 s. */
async function answering(url: string, init?: RequestInit) {
	for (let i = 0; ; i++) {
		const response = await fetch(url, init).catch((error) => (i < 300 ? undefined : Promise.reject(error)));
		if (response) return response;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export function lambdaMicrovmsDockerDouble() {
	const run = randomUUID();
	const label = `${TEST_LABEL}=${run}`;
	const objects = new Map<string, Buffer>();
	const images = new Map<string, Image>();
	const vms = new Map<string, Vm>();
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

	/** Builds the zip the bucket holds at `uri` as a new version of `target`. */
	const build = async (target: Image, uri: string | undefined, fresh: boolean): Promise<Version> => {
		const key = uri?.replace(/^s3:\/\/[^/]+\//, "") ?? "";
		const zip = objects.get(key);
		if (!zip) throw Object.assign(new Error(`${uri} is not in the bucket`), { name: "ValidationException" });
		const archive = join(tempDir("lm-double-zip"), "build.zip");
		writeFileSync(archive, zip);
		const context = tempDir("lm-double-context");
		execFileSync("python3", ["-I", "-m", "zipfile", "-e", archive, context]);
		const version = `${target.versions.length + 1}.0`;
		const dockerImage = `pi-sbx-lm-double:${run}-${target.versions.length + 1}-${randomUUID().slice(0, 8)}`;
		const child = spawn(
			"docker",
			["build", "--progress=plain", ...(fresh ? ["--pull", "--no-cache"] : []), "--label", label, "-t", dockerImage, context],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let output = "";
		child.stdout.on("data", (d) => (output += d));
		child.stderr.on("data", (d) => (output += d));
		const [code] = await once(child, "close");
		const tail = output.trimEnd().split("\n").slice(-BUILD_TAIL_LINES).join("\n");
		const result: Version =
			code === 0 ? { version, state: "SUCCESSFUL", dockerImage } : { version, state: "FAILED", stateReason: `docker build exited with ${code}:\n${tail}` };
		target.versions.push(result);
		return result;
	};
	const latestActive = (target: Image) => target.versions.findLast((v) => v.state === "SUCCESSFUL");
	/** Waits for the runner's API after the container starts again. */
	const started = (endpoint: string) => answering(`${endpoint}/health`);

	const clients: LambdaMicrovmClients = {
		// The conformance suite never asks for a Cost estimate.
		pricing: {
			async getProducts() {
				throw new Error("the Docker-backed double has no Price List API");
			},
		},
		s3: {
			async putObject({ Key, Body }) {
				objects.set(Key!, Buffer.from(Body as Uint8Array));
				return {};
			},
			async deleteObject({ Key }) {
				objects.delete(Key!);
				return {};
			},
		},
		microvms: {
			async listManagedMicrovmImages() {
				return { items: [{ imageArn: "arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1" }] };
			},
			async listMicrovmImages({ nameFilter = "" }) {
				const items = [...images.values()].filter((i) => i.name.includes(nameFilter));
				return {
					items: items.map((i) => ({ imageArn: i.imageArn, name: i.name, latestActiveImageVersion: latestActive(i)?.version })),
				};
			},
			async createMicrovmImage(input: CreateMicrovmImageRequest) {
				const target: Image = {
					imageArn: `arn:aws:lambda:us-east-1:000000000000:microvm-image:${input.name}`,
					name: input.name!,
					versions: [],
					capabilities: input.additionalOsCapabilities ?? [],
				};
				images.set(target.name, target);
				const { version } = await build(target, input.codeArtifact?.uri, false);
				return { imageArn: target.imageArn, imageVersion: version };
			},
			async updateMicrovmImage(input: UpdateMicrovmImageRequest) {
				const target = image(input.imageIdentifier!);
				target.capabilities = input.additionalOsCapabilities ?? [];
				const { version } = await build(target, input.codeArtifact?.uri, true);
				return { imageArn: target.imageArn, imageVersion: version };
			},
			async getMicrovmImageVersion({ imageIdentifier, imageVersion }) {
				const found = image(imageIdentifier!).versions.find((v) => v.version === imageVersion);
				if (!found) throw notFound(`image version ${imageVersion}`);
				return { state: found.state, stateReason: found.stateReason };
			},
			async runMicrovm({ imageIdentifier }) {
				const target = image(imageIdentifier!);
				const active = latestActive(target);
				if (!active) throw Object.assign(new Error(`image ${imageIdentifier} has no active version`), { name: "ValidationException" });
				// Fixed host ports, so the endpoint stays the same across a suspend and resume.
				const [port, hooksPort] = [await freePort(), await freePort()];
				const caps = target.capabilities.flatMap((c) => ["--cap-add", c]);
				const container = docker([
					"run", "--detach", "--label", label, ...caps,
					"-p", `127.0.0.1:${port}:${RUNNER_PORT}`, "-p", `127.0.0.1:${hooksPort}:${HOOKS_PORT}`,
					active.dockerImage!,
				]);
				await answering(`http://127.0.0.1:${hooksPort}/aws/lambda-microvms/runtime/v1/run`, { method: "POST" });
				const id = `microvm-${randomUUID()}`;
				vms.set(id, { id, container, imageArn: target.imageArn, state: "RUNNING", endpoint: `http://127.0.0.1:${port}` });
				return { microvmId: id };
			},
			async getMicrovm({ microvmIdentifier }) {
				const { state, endpoint } = vm(microvmIdentifier!);
				return { microvmId: microvmIdentifier, state, endpoint };
			},
			async createMicrovmAuthToken({ microvmIdentifier }) {
				vm(microvmIdentifier!);
				return { authToken: { "X-aws-proxy-auth": randomUUID() } };
			},
			async suspendMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				docker(["stop", found.container]);
				found.state = "SUSPENDED";
				return {};
			},
			async resumeMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				docker(["start", found.container]);
				await started(found.endpoint);
				found.state = "RUNNING";
				return {};
			},
			async terminateMicrovm({ microvmIdentifier }) {
				const found = vm(microvmIdentifier!);
				docker(["rm", "--force", "--volumes", found.container]);
				found.state = "TERMINATED";
				return {};
			},
			async listMicrovms({ imageIdentifier }) {
				const { imageArn } = image(imageIdentifier!);
				const items = [...vms.values()].filter((v) => v.imageArn === imageArn);
				return { items: items.map((v) => ({ microvmId: v.id, state: v.state, imageArn: v.imageArn })) };
			},
			// Image deletion is exercised over the in-memory double only.
			async listMicrovmImageVersions() {
				throw new Error("not modelled by this double");
			},
			async deleteMicrovmImage() {
				throw new Error("not modelled by this double");
			},
			async deleteMicrovmImageVersion() {
				throw new Error("not modelled by this double");
			},
		},
	};

	return {
		clients,
		/** What the fake bucket holds: the adapter leaves nothing there. */
		objects,
		/** Removes this run's containers and images. */
		async cleanup() {
			const ids = (args: string[]) => docker([...args, "-q", "--filter", `label=${label}`]).split("\n").filter(Boolean);
			const containers = ids(["ps", "-a"]);
			if (containers.length) docker(["rm", "-f", "-v", ...containers]);
			const built = [...new Set(ids(["images"]))];
			if (built.length) docker(["image", "rm", "-f", ...built]);
		},
	};
}
