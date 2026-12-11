// `pi-sbx lizard-setup`: checks LIZARD_API_KEY, asks the Lizard project and region and saves the `lizard` block (ADR-0014).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createLizardClient, LizardApiError, type LizardProject } from "./adapters/lizard-api.ts";
import { configDir, type LizardConfig, readConfig, writeFileAtomic } from "./config.ts";

/** The trial runs only in US regions (ADR-0014). */
const DEFAULT_REGION = "us-east-1";

export async function lizardSetup(): Promise<number> {
	// An invalid config fails here, before anything is asked.
	const saved = readConfig().lizard;
	const fail = (why: string) => (process.stderr.write(`pi-sbx: ${why}; nothing saved\n`), 1);
	const key = process.env.LIZARD_API_KEY;
	if (!key) return fail("set LIZARD_API_KEY to your Lizard API key (create one in your Lizard account) and run lizard-setup again");
	let projects: LizardProject[];
	try {
		projects = await createLizardClient(key).listProjects();
	} catch (error) {
		if (error instanceof LizardApiError && error.status === 401) return fail("Lizard refused LIZARD_API_KEY as invalid or revoked");
		throw error;
	}
	if (!projects.length) return fail("your Lizard account has no project; create one and run lizard-setup again");

	console.log("Lizard projects:");
	projects.forEach((p, i) => console.log(`  ${i + 1}) ${p.name} (${p.id})`));
	const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
	const ask = async (prompt: string, fallback: string) => {
		process.stdout.write(`${prompt} [${fallback}]: `);
		const { value, done } = await lines.next();
		return done ? undefined : String(value).trim() || fallback;
	};
	try {
		const savedIndex = projects.findIndex((p) => p.id === saved?.projectId);
		const choice = await ask("Project (number or id)", String(savedIndex + 1 || 1));
		if (choice === undefined) return fail("cancelled");
		const project = projects.find((p, i) => choice === p.id || choice === String(i + 1));
		if (!project) return fail(`no project "${choice}" in your Lizard account`);
		const region = await ask("Region", saved?.region || DEFAULT_REGION);
		if (region === undefined) return fail("cancelled");

		const lizard: LizardConfig = { projectId: project.id, region };
		const file = join(configDir(), "config.json");
		mkdirSync(configDir(), { recursive: true });
		writeFileAtomic(file, `${JSON.stringify({ ...readConfig(), lizard }, null, 2)}\n`);
		console.log(`Saved lizard (project ${project.name}, region ${region}) in ${file}.`);
		return 0;
	} finally {
		await lines.return?.();
	}
}
