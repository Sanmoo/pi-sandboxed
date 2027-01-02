// Opening a new Sandbox: environment, image, creation and Contract check, each step on its own log line.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type CheckoutSource, copyCheckout } from "./checkout.ts";
import { checkContract } from "./contract.ts";
import { environmentKey } from "./environment.ts";
import type { ResolvedProfile } from "./profile.ts";

export type SetupLog = (line: string, type?: "info" | "warning" | "error") => void;

/** pi-sbx's log lines: notifications in the UI, stderr without one (print mode, subagent children). */
export const setupLog =
	(ctx: ExtensionContext): SetupLog =>
	(line, type = "info") =>
		ctx.hasUI ? ctx.ui.notify(line, type) : process.stderr.write(`${line}\n`);

export interface OpenedSandbox {
	id: string;
	/** Optional CLIs found by the Contract check (`OPTIONAL_CLIS` order), for the agent's context block. */
	optionalClis: string[];
}

// Images being ensured, by adapter and Environment key; on `globalThis`, so every instance of the extension in this process shares them.
const builds = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-sandboxed:image-builds")] ??= new Map()) as Map<
	string,
	{ rebuild: boolean; image: Promise<string> }
>;

/** Runs `build`, or waits for the one already running for `id`; a rebuild waits out a common build and then runs its own. */
function sharedBuild(id: string, rebuild: boolean, log: (line: string) => void, build: () => Promise<string>): Promise<string> {
	const current = builds.get(id);
	if (current && (current.rebuild || !rebuild)) {
		log("waiting for another open, which is already preparing this image");
		return current.image;
	}
	if (current) log("waiting for the build in progress before rebuilding");
	const image: Promise<string> = (current ? current.image.then(build, build) : build()).finally(() => {
		if (builds.get(id)?.image === image) builds.delete(id);
	});
	builds.set(id, { rebuild, image });
	return image;
}

/** Lets a caller that may give up on an open act between its steps; a throw leaves no Sandbox. */
export interface OpenHooks {
	/** After the image is ready. */
	beforeCreate?(): void;
	/** As soon as the Sandbox exists, before anything enters it. */
	created?(id: string): void;
	/** After the checkout is copied, before the Sandbox is ready. */
	copied?(id: string): Promise<void>;
}

/**
 * Builds (if needed) the image of the profile's Sandbox environment, creates a Sandbox from it, checks the
 * Contract and copies `checkout` into it; a Sandbox failing the check or the copy is destroyed.
 * `PI_SBX_REBUILD=1` (`pi-sbx --rebuild`) forces the build.
 */
export async function openSandbox(
	{ adapter, environment, source, idleStopMinutes, image: settings, size }: ResolvedProfile,
	log: SetupLog,
	checkout?: CheckoutSource,
	hooks?: OpenHooks,
): Promise<OpenedSandbox> {
	const started = performance.now();
	if (source === "user") log(`pi-sbx · environment: the profile names no project environment; using your default environment ${environment.dir}`, "warning");
	else log(`pi-sbx · environment: ${environment.dir} (${source})`);
	const rebuild = process.env.PI_SBX_REBUILD === "1";
	const key = environmentKey(environment, adapter.name, settings);
	const image = await step(log, "image", (stepLog) =>
		sharedBuild(`${adapter.name}\0${key}`, rebuild, stepLog, () => adapter.ensureImage(environment, key, stepLog, { rebuild, image: settings })),
	);
	hooks?.beforeCreate?.();
	const id = await step(log, "sandbox", () => adapter.create(image, idleStopMinutes, size), (id) => `created ${id}`);
	try {
		hooks?.created?.(id);
	} catch (error) {
		await adapter.destroy(id).catch(() => {});
		throw error;
	}
	const optionalClis = await step(
		log,
		"contract",
		() => checkContract(adapter, id).catch(async (error) => {
			await adapter.destroy(id).catch(() => {});
			throw error;
		}),
		(clis) => `ok; optional CLIs: ${clis.join(", ") || "none"}`,
	);
	// Only a newly created Sandbox gets the checkout; reattaching an existing one (#11) must skip this.
	if (checkout) {
		await copyCheckout(adapter, id, checkout, log).catch(async (error) => {
			await adapter.destroy(id).catch(() => {});
			throw error;
		});
	}
	await hooks?.copied?.(id).catch(async (error) => {
		await adapter.destroy(id).catch(() => {});
		throw error;
	});
	log(`pi-sbx · ready in ${((performance.now() - started) / 1000).toFixed(1)}s`);
	return { id, optionalClis };
}

export async function step<T>(
	log: SetupLog,
	name: string,
	run: (stepLog: (line: string) => void) => Promise<T>,
	describe: (result: T) => string = String,
): Promise<T> {
	const prefix = `pi-sbx · ${name}`;
	log(`${prefix}…`);
	try {
		const result = await run((line) => log(`${prefix}: ${line}`));
		log(`${prefix}: ${describe(result)}`);
		return result;
	} catch (error) {
		log(`${prefix}: failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		throw error;
	}
}
