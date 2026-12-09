# The agent may request a Host command, approved call by call

Until now only files left the Sandbox, and only with the user's approval (ADR-0002). But some actions cannot run in the Sandbox because its credentials are scoped down on purpose: `gh repo edit` gets HTTP 403 with the Sandbox's GitHub token although the account is an admin, and the agent could only hand the user a command to paste into another terminal. We let the agent ask for a Host command through the `host_bash` tool: the user sees the full command (control characters escaped), the reason and the host directory, and approves, edits or declines that single call. It runs in the session's host cwd with the unfiltered environment of the Pi process, reusing Pi's built-in bash tool with its local operations (timeout, truncation, abort). Approval reuses the transfer mechanism: the root session's UI, dialogs serialized per UI, refusal when no root UI is reachable, never auto-approved.

## Considered Options

- **A per-session allowlist of approved commands**: a reused approval could run in a different cwd or repository state without the user seeing it.
- **A user-only `/sbx-host` command**: the user already has a terminal; the problem is approving the agent's requests.
- **Scrubbing the host environment**: the scoped Sandbox credentials are exactly why the feature exists; the command needs the user's own.

## Consequences

- The trust boundary now lets commands, not only files, cross to the host, each one under an explicit approval.
- The tool is named `host_bash`, so host extensions that rewrite the `bash` tool's commands do not change what the user approved.
- The dialog escapes backslashes as well as control and bidi characters, so a real newline (`\n`) cannot pass for a literal backslash-n; commands with backslashes read doubled.
- No separate audit log: the tool call and its result are in the session file.
- Subagents reach it only when their agent definition lists it, like the transfer tools.
