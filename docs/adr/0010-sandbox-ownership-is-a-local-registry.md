# Sandbox ownership is a local registry, not labels on the Sandbox

`pi-sbx prune` destroyed every stopped Sandbox, including the one of an open session after an Idle stop and Resumable Sandboxes holding uncommitted work. To remove only Orphaned Sandboxes it must know which sessions would still reattach each one, and whether one is open now. We keep that in a registry on the user's machine, one file per Sandbox under `<config dir>/sandboxes/`, written by the root session: the repository, every session that attached the Sandbox (with its session file), the last use, whether the last turn left uncommitted changes, and the PID of the `pi` holding it.

A Sandbox the registry does not know (created before the registry, or on another machine) has an unknown owner and is treated like a Resumable Sandbox: never removed by default.

## Considered Options

- **Labels on the Sandbox**: travel with it across machines, but every adapter must change, Docker labels cannot be updated after creation (the sessions of a Sandbox and its last use change), and a MicroVM carries no tag today.
- **Scanning Pi's session files for Sandbox records**: covers Sandboxes that already exist, but ties pi-sbx to Pi's session directory layout and cannot tell an Orphaned Sandbox from one created on another machine.

## Consequences

- Adapters are unchanged.
- A remote Sandbox is protected from a prune on another machine only because its owner is unknown there; that machine cannot tell it is in use.
- An open session is recognised by a live PID: a crashed `pi` leaves a Resumable Sandbox, and a reused PID protects a Sandbox that is not in use, never the opposite.
- The registry is not the source of what a session reattaches (the session's own record is); losing it only turns Sandboxes into unknown-owner ones.
