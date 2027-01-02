// A launch of `sandbox_subagent`, or of its `continue`: everything that can be checked without creating anything, with
// the consent asked and the branches fixed to commits.
import { execFile, execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { SandboxAdapter } from "./adapter.ts";
import { packFiles, resolveFiles } from "./agent-files.ts";
import { serialized } from "./approval.ts";
import { type CheckoutSource, checkoutSource, NO_HOOKS } from "./checkout.ts";
import { requireAdapterConsent, requireLambdaMicrovmSizeConsent } from "./consent.ts";
import { githubCredentialStatus } from "./github.ts";
import { type ResolvedProfile, resolveProfile } from "./profile.ts";
import { pidAlive, type RegistryAgent, type RegistryEntry } from "./registry.ts";
import { hostPath } from "./transfer.ts";

/** A launch, fixed when it was asked for: the branches are commits by then. */
export interface Launch {
	description: string;
	repo: string;
	branch: string;
	/** Where the branch starts or, continuing, its last commit on the host: the anchor's instructions come from it. */
	commit: string;
	refs: Record<string, string>;
	profile: ResolvedProfile;
	/** The code to copy; a continued Sandbox gets none. */
	checkout?: CheckoutSource;
	/** The host paths of `files`, and the copy of them to send. */
	files: string[];
	pack: { dir: string; archive: string };
	/** The Sandbox of `continue`, as recorded when it was asked for. */
	kept?: { sandboxId: string; agent: RegistryAgent };
}

export const dropPack = ({ pack }: Launch) => rmSync(pack.dir, { recursive: true, force: true });

const run = promisify(execFile);

export const parameters = Type.Object({
	prompt: Type.String({ description: "The task for the agent" }),
	description: Type.String({ description: "A short description of the task (shown in the UI)" }),
	repo: Type.Optional(Type.String({ description: "Path of the git checkout on the user's machine whose code the agent works on; required without `continue`" })),
	branch: Type.Optional(Type.String({ description: "Branch the agent works on, under that name, in its Sandbox; required without `continue`" })),
	continue: Type.Optional(
		Type.String({
			description:
				"Id of an agent whose Sandbox was kept: the new agent takes it over, with the files as they were left. Excludes `repo`, `branch`, `from`, `refs` and `profile`",
		}),
	),
	from: Type.Optional(Type.String({ description: "Commit where a new branch starts; only for a branch that does not exist yet" })),
	refs: Type.Optional(Type.Array(Type.String(), { description: "Other local branches of the repository the agent gets too" })),
	profile: Type.Optional(Type.String({ description: "Sandbox profile of the repository (default: its default one)" })),
	subagent_type: Type.Optional(Type.String({ description: "Agent type, as in `subagent` (default general-purpose)" })),
	model: Type.Optional(Type.String({ description: "Model, as in `subagent`" })),
	thinking: Type.Optional(Type.String({ description: "Thinking level, as in `subagent`" })),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "Files and directories of the user's machine to copy to the same absolute paths in the Sandbox, for what is not in git",
		}),
	),
});

export type Params = Static<typeof parameters>;

const git = async (cwd: string, ...args: string[]) => (await run("git", [...NO_HOOKS, ...args], { cwd })).stdout.trim();

/** The token and the consents a Sandbox of `profile` needs, asked in the orchestrator's UI. */
async function approve(ctx: ExtensionContext, repo: string, profile: ResolvedProfile): Promise<void> {
	githubCredentialStatus(repo);
	// Under the key `pi-sbx` would use in that checkout; one launch at a time, so once.
	const consentCtx = { cwd: repo, hasUI: ctx.hasUI, ui: ctx.ui } as ExtensionContext;
	const consent = async () => {
		await requireAdapterConsent(consentCtx, profile);
		await requireLambdaMicrovmSizeConsent(consentCtx, profile);
	};
	await (ctx.hasUI ? serialized(ctx.ui, consent) : consent());
}

/** Checks everything that can be checked without creating anything, asks for consent, and pins branches to commits. */
export async function prepareRequest(ctx: ExtensionContext, params: Params, adapters: Record<string, SandboxAdapter>): Promise<Launch> {
	for (const field of ["repo", "branch"] as const) {
		if (params[field] === undefined) throw new Error(`"${field}" is required without "continue"`);
	}
	const path = hostPath(ctx, params.repo!);
	const repo = await git(path, "rev-parse", "--show-toplevel").catch(() => {
		throw new Error(`${path} is not a git checkout`);
	});
	const commitOf = (rev: string) => git(repo, "rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{commit}`).catch(() => undefined);
	const { from } = params;
	const branch = params.branch!;
	await git(repo, "check-ref-format", `refs/heads/${branch}`).catch(() => {
		throw new Error(`"${branch}" is not a valid branch name`);
	});
	const tip = await commitOf(`refs/heads/${branch}`);
	if (tip && from !== undefined) throw new Error(`branch ${branch} already exists in ${repo}: leave out "from", or use another branch name`);
	if (!tip && from === undefined) throw new Error(`branch ${branch} does not exist in ${repo}: give "from", the commit where it starts`);
	const commit = tip ?? (await commitOf(from!));
	if (!commit) throw new Error(`"from": ${from} is not a commit of ${repo}`);
	const refs: Record<string, string> = {};
	for (const ref of params.refs ?? []) {
		// `rev-parse` alone takes `main~0`; `show-ref --verify` takes only the name of a branch.
		const sha = await git(repo, "show-ref", "--verify", "--hash", "--", `refs/heads/${ref}`).catch(() => undefined);
		if (!sha) throw new Error(`"refs": ${ref} is not a local branch of ${repo}`);
		refs[ref] = sha;
	}
	const files = await resolveFiles(ctx, params.files ?? []);
	const profile = resolveProfile(repo, { profile: params.profile }, adapters);
	await approve(ctx, repo, profile);
	const checkout = { ...checkoutSource(repo, profile), request: { branch, commit, refs } };
	// Last, so that nothing is left by a refusal.
	const pack = await packFiles(files);
	return { description: params.description, repo, branch, commit, refs, profile, checkout, files, pack };
}

/** The request of a `continue`, from the Sandbox's registry entry; throws when it cannot be taken over. */
export async function prepareContinue(
	ctx: ExtensionContext,
	params: Params,
	adapters: Record<string, SandboxAdapter>,
	entry: RegistryEntry,
): Promise<Launch> {
	const { adapter: adapterName, sandboxId, repository: repo } = entry;
	const agent = entry.agent!;
	const { branch, ids } = agent;
	if (pidAlive(entry.pid)) throw new Error(`Sandbox ${sandboxId} is in use by agent "${agent.description}" (pi PID ${entry.pid})`);
	if (agent.opening) throw new Error(`Sandbox ${sandboxId} cannot be continued: its first opening did not finish, so code or dependencies may be missing`);
	await git(repo, "rev-parse", "--git-dir").catch(() => {
		throw new Error(`${repo}, the repository of Sandbox ${sandboxId}, is gone or is not a git checkout any more: nothing was launched`);
	});
	const files = await resolveFiles(ctx, params.files ?? []);
	const profile = resolveProfile(repo, agent.profile === undefined ? { adapter: adapterName } : { profile: agent.profile }, adapters);
	if (profile.adapterName !== adapterName) {
		throw new Error(`profile "${agent.profile}" now uses adapter ${profile.adapterName}, and Sandbox ${sandboxId} is of adapter ${adapterName}`);
	}
	if (!(await profile.adapter.list()).some((s) => s.id === sandboxId)) throw goneError(repo, ids[0]!, `${adapterName} ${sandboxId}`);
	await approve(ctx, repo, profile);
	const brought = await git(repo, "rev-parse", "--verify", "-q", `refs/sbx/${ids[0]}/${branch}`).catch(() => undefined);
	const pack = await packFiles(files);
	return { description: params.description, repo, branch, commit: brought ?? agent.commit, refs: {}, profile, files, pack, kept: { sandboxId, agent } };
}

/** The refs under `refs/sbx/<prefix>/` of `repo`, one per line; undefined when it cannot be read. */
export function hostRefs(repo: string, prefix: string): string | undefined {
	try {
		return execFileSync("git", [...NO_HOOKS, "for-each-ref", "--format=%(refname) %(objectname:short)", `refs/sbx/${prefix}/`], {
			cwd: repo,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

export function goneError(repo: string, prefix: string, sandbox: string): Error {
	const refs = hostRefs(repo, prefix);
	const where =
		refs === undefined
			? `Its commits cannot be looked up: ${repo} is gone, or is not a git checkout any more.`
			: refs
				? `Its commits are in ${repo}:\n${refs}`
				: `No commit of it reached ${repo} (refs/sbx/${prefix}/ is empty).`;
	return new Error(`Sandbox ${sandbox} no longer exists. ${where}`);
}
