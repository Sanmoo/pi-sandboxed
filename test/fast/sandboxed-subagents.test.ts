// `sandbox_subagent` (#136): an Orchestrator session launches subagents that work in Sandboxes of their own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { git } from "../helpers/git-repo.ts";
import { targetRepo, withOrchestrator } from "../helpers/orchestrator.ts";

const commit = (who: string) => `echo ${who} > quem && git add quem && git commit -qm ${who}`;

test("two launches in one message each work in their own Sandbox, and their commits come back under their ids", async () => {
	const repo = targetRepo();
	const tip = git(repo, "rev-parse", "t/1");
	await withOrchestrator({}, async (o) => {
		const launched = await o.calls(o.sandboxed("A", [commit("A")], { repo, branch: "t/1" }), o.sandboxed("B", [commit("B")], { repo, branch: "t/1" }));
		const ids = launched.map(o.idOf);
		assert.match(launched[0]!.text, new RegExp(`refs/sbx/${ids[0]}/`));
		const finished = await o.wait(...ids);
		assert.equal((await o.adapter.list()).length, 2, finished.map((r) => r.text).join("\n"));
		assert.deepEqual(ids.map((id) => git(repo, "show", `refs/sbx/${id}/t/1:quem`)), ["A", "B"]);
		assert.equal(git(repo, "rev-parse", "t/1"), tip, "the host's branch did not move");
	});
});
