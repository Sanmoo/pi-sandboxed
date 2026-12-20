# AGENTS.md

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues (Sanmoo/pi-sandboxed) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default label vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Grilling sessions

Before the first round of a grilling session, read `docs/agents/grilling.md`: how deep the plan goes and the adversarial review that precedes publication.

## Integration through pull requests

A ruleset protects `main`, so every implementation task finishes with a pull request. This replaces the global default of fast-forwarding the task branch into the local checkout:

0. Start the task branch from `origin/main` after `git fetch origin`, not from the local `main`, which may be behind merged PRs.
1. Push the task branch and open a PR against `main` (body per the `pr` skill), closing the tickets it resolves.
2. Check that the PR is mergeable: `gh pr view <n> --json mergeable,mergeStateStatus`. Right after creation GitHub may report `UNKNOWN`; re-check until it settles.
3. When it is `CONFLICTING` or `BEHIND`, rebase the branch onto `origin/main` in its worktree, rerun the tests, and push with `git push --force-with-lease=refs/heads/<branch>:<pre-rebase-oid>`. This rebase and push of the PR branch are authorized without asking. Return to step 2.
4. Report the PR once it is mergeable and leave the merge to the user. Remove the task worktree and branch after the PR is merged.
