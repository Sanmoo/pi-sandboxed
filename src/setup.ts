// Opening a new Sandbox: environment, image, creation and Contract check, each step on its own log line.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SandboxAdapter } from "./adapter.ts";
import { type CheckoutSource, copyCheckout } from "./checkout.ts";
import { checkContract } from "./contract.ts";
import { environmentKey, findEnvironment } from "./environment.ts";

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

/**
 * Builds (if needed) the image of the session's Sandbox environment, creates a Sandbox from it, checks the
 * Contract and copies `checkout` into it; a Sandbox failing the check or the copy is destroyed.
 * `PI_SBX_REBUILD=1` (`pi-sbx --rebuild`) forces the build.
 */
export async function openSandbox(
	adapter: SandboxAdapter,
	log: SetupLog,
	cwd: string,
	checkout?: CheckoutSource,
): Promise<OpenedSandbox> {
	const started = performance.now();
	const { environment, source } = findEnvironment(cwd, adapter.contract);
	if (source === "user") log(`pi-sbx · environment: no .pi-sbx/Dockerfile here; using your default environment ${environment.dir}`, "warning");
	else log(`pi-sbx · environment: ${environment.dir} (${source})`);
	const rebuild = process.env.PI_SBX_REBUILD === "1";
	const image = await step(log, "image", (stepLog) =>
		adapter.ensureImage(environment, environmentKey(environment, adapter.name), stepLog, { rebuild }),
	);
	const id = await step(log, "sandbox", () => adapter.create(image), (id) => `created ${id}`);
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
