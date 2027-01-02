# pi-sandboxed

A Pi extension that runs the tools of a session, and of its subagents, inside an isolated environment chosen per invocation.

## Language

**Sandbox**:
The isolated environment where the tools of a sandbox-mode session (and of its child sessions) run. It belongs to the session that opened it: a root session, which shares it with its child sessions, or a Sandboxed subagent, which shares it with no one.
_Avoid_: container, VM, box

**Orchestrator session**:
A session outside sandbox mode, whose own tools run on the host, that launches Sandboxed subagents.
_Avoid_: parent, host session

**Sandboxed subagent**:
A subagent that an Orchestrator session launched to work in a Sandbox of its own. A subagent of a sandbox-mode root is not one: it shares the root's Sandbox.
_Avoid_: remote agent, worker

**Outbox**:
The directory in a Sandboxed subagent's Sandbox whose files reach the user's machine without approval, into a directory only that Sandbox writes to.
_Avoid_: artifacts, downloads

**Sandbox adapter**:
The mechanism that creates and operates Sandboxes (`docker`, `docker-dind`, `daytona`, `lambda-microvm`, `lizard`); every one implements the same interface (`src/adapter.ts`).
_Avoid_: backend, provider, driver

**Sandbox environment**:
A directory holding a Dockerfile, the whole build context of a Sandbox image: one of a repository's `.pi-sbx/<name>/` directories, the user's default environment, or a built-in one.
_Avoid_: devcontainer, image definition, template; and Lizard's "environment" (a set of variables) is a different thing

**Sandbox profile**:
A named choice of Sandbox adapter and Sandbox environment, of what a new Sandbox receives besides the checkout, of its image settings, and, for `lizard`, of its size (`nano`, `mini`, `small`, `medium`, `large` or `big`, `small` by default), declared by a repository, one of which is its default. The size applies when the Sandbox is created from the image and is not part of the Environment key: changing it rebuilds nothing.
_Avoid_: preset, mode, config

**Image settings**:
What a Sandbox profile sets about its image beyond the Sandbox environment, part of the Environment key; only `lambda-microvm` has them: the architecture (`arm64` by default) and the memory size (2048 MiB by default).
_Avoid_: instance type, machine size

**Implicit profile**:
The unnamed Sandbox profile a session gets without a declared one: in a repository without `.pi-sbx/config.json` (the user's adapter and default environment), or with an ad hoc `--adapter` (that adapter with the default profile's environment).
_Avoid_: default profile (that one is declared)

**Environment key**:
The identity of a built image: a canonical hash of the Sandbox environment (sorted paths with each file's sha256) plus the adapter, followed by the Sandbox profile's image settings for the adapter that has them (`lambda-microvm`: architecture and memory). `lizard` names its image (a snapshot) `pi-sbx-<Environment key>-<region>`, the hash shortened to 24 characters: the region, since a snapshot restores only in its own region, enters the identity through that name, not through the Environment key itself.
_Avoid_: image tag, cache key

**Contract**:
The minimum set of tools a Sandbox environment must provide (`sh`, `bash`, `git`, `tar`, `find`, `grep`, plus what the adapter needs, such as `dockerd` or `python3`).
_Avoid_: requirements; and do not call the Sandbox adapter's interface a "contract"

**Idle stop**:
The Sandbox of a root session, or of a Sandboxed subagent, on a charging adapter is stopped after `idleStopMinutes` without session activity (a prompt, a `!` command, or an agent run in progress that is not waiting on a dialog); a Sandboxed subagent's activity is its run; Pi stays open and the next prompt, `!` command or Sandbox operation resumes it; a run that reaches no Sandbox (such as a tool-free turn started by another extension) does not.
_Avoid_: suspend, hibernate, pause (Daytona's `paused` is a different state; Lizard's pause is how one of its Sandboxes stops)

**Unused image**:
An image built for a Sandbox environment that no Sandbox, running or stopped, was created from; `pi-sbx prune` deletes it, and a session that needs it again builds it again, even one open on another machine. For `lambda-microvm`, also a version of an image other than its latest successful build (an older one, or a failed build) that no such Sandbox came from. An image or version still building is never one.
_Avoid_: stale image, dangling image, orphaned image (an Orphaned Sandbox is a different thing)

**Cost estimate**:
What a Sandbox has cost over its whole life (running and stopped, across every session that used it), in USD, as its provider estimates it at list price before credits. It is not the bill.
_Avoid_: credits, billing, spend

**Resumable Sandbox**:
A stopped Sandbox that a session not open now would still reattach when resumed; or a Sandboxed subagent's Sandbox that no `pi` holds and a new Sandboxed subagent can still continue, stopped or left running by a crash.
_Avoid_: suspended, paused, idle (an Idle stop leaves the session open, and that Sandbox is in use)

**Orphaned Sandbox**:
A Sandbox no session would reattach any more: its session replaced it, or every session that used it is gone; or a Sandboxed subagent's Sandbox that was to be destroyed and could not be, or whose first opening never finished before its `pi` let it go.
_Avoid_: stale, dangling, leftover

**Host command**:
A shell command the agent asks to run on the host, outside the Sandbox; it runs only after the user approves that single call.
_Avoid_: escape hatch, sudo

**Host namespace**:
A namespace of host tools (an extension's or an MCP server's, by its namespace name) that the user lists in `hostNamespaces` of their own config, so that a Sandbox session may call its tools; they run on the host, and those not declared read-only ask the user first unless set not to (ADR-0015).
_Avoid_: trusted namespace, host MCP
