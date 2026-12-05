// Opening a new Sandbox: image, then creation, each step on its own log line.
import type { SandboxAdapter } from "./adapter.ts";
import { BUILTIN_ENVIRONMENT, environmentKey } from "./environment.ts";

export type SetupLog = (line: string, type?: "info" | "error") => void;

/** Ensures the environment's image and creates a Sandbox from it; returns the Sandbox id. */
export async function openSandbox(adapter: SandboxAdapter, log: SetupLog): Promise<string> {
	const started = performance.now();
	// shortcut: always the built-in environment; #8 adds the project's `.pi-sbx/` and the user's default.
	const environment = BUILTIN_ENVIRONMENT;
	const image = await step(log, "image", (stepLog) =>
		adapter.ensureImage(environment, environmentKey(environment, adapter.name), stepLog),
	);
	const id = await step(log, "sandbox", () => adapter.create(image), (id) => `created ${id}`);
	log(`pi-sbx · ready in ${((performance.now() - started) / 1000).toFixed(1)}s`);
	return id;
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
