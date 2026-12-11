// The user's consent to what a repository's `.pi-sbx/config.json` asks for (ADR-0007), asked once per repository
// and subject and saved, yes or no, in `<config dir>/consent.json`: {"<canonical repository root>": {"<subject>": true}}.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BASELINE_MIB } from "./adapter.ts";
import { configDir } from "./config.ts";
import { repositoryRoot } from "./environment.ts";
import { isObject, type ResolvedProfile } from "./profile.ts";

type Decisions = Record<string, Record<string, boolean>>;

/** Adapters a project profile may only choose with consent, and what that consent is to. */
const ADAPTER_RISKS: Record<string, string> = {
	"docker-dind": "runs a --privileged container on this machine",
	daytona: "sends the checkout to a remote Sandbox on Daytona, billed to your account",
	"lambda-microvm": "sends the checkout to a remote Sandbox on AWS Lambda MicroVMs, billed to your AWS account",
	lizard: "sends the checkout to a remote Sandbox on Lizard, billed to your account",
};

/** Asks before a project profile opens a privileged or remote adapter; an adapter the user typed never asks. */
export async function requireAdapterConsent(ctx: ExtensionContext, profile: ResolvedProfile): Promise<void> {
	const risk = ADAPTER_RISKS[profile.adapterName];
	if (profile.name === undefined || !risk) return;
	await requireConsent(ctx, `adapter:${profile.adapterName}`, `the ${profile.adapterName} adapter`, `Profile "${profile.name}" ${risk}.`);
}

/** Asks before the project's `carry` enters a new Sandbox; a list within one already allowed does not ask, one with a new path does. */
export async function requireCarryConsent(ctx: ExtensionContext, carry: string[] | undefined): Promise<void> {
	if (!carry?.length) return;
	const paths = [...new Set(carry)].sort();
	const allowedBefore = (saved: Record<string, boolean>) =>
		Object.entries(saved).some(([subject, allowed]) => allowed && subject.startsWith("carry:") && paths.every((path) => carriedIn(subject).includes(path)));
	await requireConsent(
		ctx,
		`carry:${JSON.stringify(paths)}`,
		`the carry list ${paths.join(", ")}`,
		"These ignored files are copied into every new Sandbox, which may be remote.",
		allowedBefore,
	);
}

/** Asks before a new lambda-microvm Sandbox is larger, so costlier, than the baseline; an allowed size covers smaller ones (#89). */
export async function requireLambdaMicrovmSizeConsent(ctx: ExtensionContext, profile: ResolvedProfile): Promise<void> {
	const memoryMiB = profile.image?.memoryMiB;
	if (profile.adapterName !== "lambda-microvm" || !memoryMiB || memoryMiB <= BASELINE_MIB) return;
	const prefix = "size:lambda-microvm:";
	const allowedBefore = (saved: Record<string, boolean>) =>
		Object.entries(saved).some(([subject, allowed]) => allowed && subject.startsWith(prefix) && Number(subject.slice(prefix.length)) >= memoryMiB);
	const multiple = memoryMiB / BASELINE_MIB;
	await requireConsent(
		ctx,
		`${prefix}${memoryMiB}`,
		`a ${memoryMiB} MiB lambda-microvm Sandbox (${multiple} vCPUs, ${multiple}x the baseline price)`,
		`Profile "${profile.name}" sets "memoryMiB", billed to your AWS account at ${multiple} times the ${BASELINE_MIB} MiB baseline.`,
		allowedBefore,
	);
}

/** The paths of a saved `carry:[...]` subject; none when it was edited into something else. */
function carriedIn(subject: string): unknown[] {
	try {
		const paths = JSON.parse(subject.slice("carry:".length));
		return Array.isArray(paths) ? paths : [];
	} catch {
		return [];
	}
}

/**
 * Resolves when the user allows `subject` for the repository of `ctx.cwd`: from a saved decision, else by asking.
 * Without a saved decision for `subject`, `implied` may allow it from the repository's other saved decisions.
 * A refusal (now or saved) or a missing interactive UI throws, naming how to allow it.
 */
export async function requireConsent(
	ctx: ExtensionContext,
	subject: string,
	what: string,
	details: string,
	implied?: (saved: Record<string, boolean>) => boolean,
): Promise<void> {
	const root = realpathSync(repositoryRoot(ctx.cwd));
	const file = join(configDir(), "consent.json");
	const decisions = readDecisions(file);
	const howToAllow = `set ${JSON.stringify(subject)}: true under "${root}" in ${file}`;
	let allowed = decisions[root]?.[subject] ?? (implied?.(decisions[root] ?? {}) || undefined);
	if (allowed === undefined) {
		if (!ctx.hasUI) throw new Error(`${root} chooses ${what}, which needs your consent: run pi-sbx interactively to answer, or ${howToAllow}`);
		allowed = await ctx.ui.confirm(
			`Allow ${what} for this repository?`,
			`${root}/.pi-sbx/config.json chooses ${what}. ${details} Your answer is saved in ${file}.`,
		);
		decisions[root] = { ...decisions[root], [subject]: allowed };
		mkdirSync(configDir(), { recursive: true });
		writeFileSync(file, `${JSON.stringify(decisions, null, 2)}\n`);
	}
	if (!allowed) throw new Error(`you refused ${what} for ${root}; to allow it, ${howToAllow}`);
}

function readDecisions(file: string): Decisions {
	if (!existsSync(file)) return {};
	let decisions: unknown;
	try {
		decisions = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`invalid consent file ${file}: ${(error as Error).message}`);
	}
	const valid = isObject(decisions) && Object.values(decisions).every((d) => isObject(d) && Object.values(d).every((v) => typeof v === "boolean"));
	if (!valid) throw new Error(`invalid consent file ${file}: expected {"<repository>": {"<subject>": true or false}}`);
	return decisions as Decisions;
}
