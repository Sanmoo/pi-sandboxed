# A subagent may own its Sandbox while its orchestrator stays on the host

Orchestrating many subagents runs every test and build on the user's machine, or, in sandbox mode, on one Sandbox that all of them share (ADR-0002). So with `subagentSandboxes: true` in the user's config, an ordinary session (the Orchestrator session) gets `sandbox_subagent`, which launches a pi-subagents agent that works in a Sandbox of its own. For such a Sandboxed subagent, this replaces ADR-0002's rule that a child never creates or stops a Sandbox.

The agent's model loop stays in the Pi process; its commands and files are in the Sandbox. The extension uses only pi-subagents' public service, captured when the Orchestrator session starts (each child publishes its own under the same symbol), and registers its one workspace provider. The directory the provider gives the child, its anchor under `$XDG_CACHE_HOME/pi-sbx/anchors/`, is not a checkout: it holds only the target repository's instructions file, so nothing else of the target loads on the host, and its path is the key by which the child finds its Sandbox. The Orchestrator session opens, keeps alive, syncs for and stops that Sandbox; the child only reaches it, looking it up at every operation. It is never replaced when it ends. The commits come back after each turn under `refs/sbx/<agent id>/<branch>`, and no branch of the user's moves.

No tool of a Sandboxed subagent may run on the host, and pi-subagents' defaults would let one: a child without this extension, or with another extension's `bash` winning the name, has the host's tools, and a provider that returns nothing leaves the child in the Orchestrator session's directory. So a launch is refused unless this extension is installed in the user's settings (which children load); a child that bound its extensions without it is stopped before its first turn; a child with a replaced built-in has every call blocked and is stopped; and a launch that cannot get its Sandbox fails the agent instead of returning no workspace.

Files outside git travel two ways, neither asking for approval. The launch's `files` are the Orchestrator session's choice, which already runs on the host: they are copied at launch, links followed, and sent to the same absolute paths. What the agent leaves in `/outbox`, its Outbox, is copied after each turn into `$XDG_CACHE_HOME/pi-sbx/outbox/<agent id>/`, which then matches it. This is an exception to ADR-0002's approval of transfers: only that Sandbox writes to the folder, nothing in it runs, and it gets the defenses of an approved download (the archive is checked and extracted apart, links and special files are dropped, modes are masked) before it replaces the host's copy. A fetch that fails, or that cannot be told to be needed, counts as a failed sync: the Sandbox is kept.

## Considered Options

- **One big Sandbox for the whole session:** works today, but limits everyone to one machine's size and takes the orchestrator with it.
- **One `pi-sbx -p` process per agent:** loses steering, notices and questions.
- **A marker in the prompt of `subagent`:** a contract the model cannot see.
- **Moving the user's branch by itself:** breaks after a rebase and touches what is the user's.

## Consequences

- pi-sandboxed must be installed in the user's settings, not per project or with `pi -e`.
- The stop of a child that lacks the extension relies on pi-subagents' `subagents:child:bound` event.
- An agent's Sandbox is in the ownership registry (ADR-0010) with the agent's task, and is Resumable with no session record; one still opening when its `pi` died, or one that could not be destroyed, is Orphaned.
