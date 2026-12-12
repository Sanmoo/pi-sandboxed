// `pi-sbx lizard-setup`: checks the Lizard API key, asks the Lizard project and region and saves the `lizard` block
// (ADR-0014); it can also save LIZARD_API_KEY in the owner-only key file, so the variable is no longer needed.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { lizardKeyFile, readLizardApiKey } from "./adapters/lizard.ts";
import { createLizardClient, LizardApiError, type LizardProject } from "./adapters/lizard-api.ts";
import { configDir, type LizardConfig, readConfig, writeFileAtomic } from "./config.ts";

/** The trial runs only in US regions (ADR-0014). */
const DEFAULT_REGION = "us-east-1";

export async function lizardSetup(): Promise<number> {
	// An invalid config fails here, before anything is asked.
	const saved = readConfig().lizard;
	const fail = (why: string) => (process.stderr.write(`pi-sbx: ${why}; nothing saved\n`), 1);
	const key = readLizardApiKey();
	if (!key)
		return fail(
			`set LIZARD_API_KEY to your Lizard API key (create one in your Lizard account), or put it in ${lizardKeyFile()}, and run lizard-setup again`,
		);
	let projects: LizardProject[];
	try {
		projects = await createLizardClient(key).listProjects();
	} catch (error) {
		if (error instanceof LizardApiError && error.status === 401) return fail("Lizard refused the LIZARD_API_KEY as invalid or revoked");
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

		// Offered only when the key came from the variable and the file doesn't hold it yet; end of input means no.
		const keyFile = lizardKeyFile();
		const inFile = existsSync(keyFile) && readFileSync(keyFile, "utf8").trim() === key;
		if (!inFile && (await ask(`Save LIZARD_API_KEY in the key file ${keyFile} (owner-only), so the variable is not needed? (y/n)`, "n"))?.toLowerCase().startsWith("y")) {
			writeFileAtomic(keyFile, `${key}\n`, 0o600);
			console.log(`Saved the key in ${keyFile}.`);
		}
		return 0;
	} finally {
		await lines.return?.();
	}
}
