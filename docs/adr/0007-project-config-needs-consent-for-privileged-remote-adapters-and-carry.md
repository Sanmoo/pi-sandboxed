# A repository's pi-sbx config needs the user's consent for privileged or remote adapters and for carry

`.pi-sbx/config.json` comes with the repository, so a cloned repository could pick `docker-dind` (a `--privileged` container on the host) or `daytona` (remote, billed, the checkout leaves the machine), or add `carry` paths that copy gitignored files such as `.env` into the Sandbox. Building the repository's Dockerfile already happens without asking, and `postCopy` only runs inside the Sandbox, so neither needs consent. We ask once per repository root and adapter when the project config resolves to `docker-dind` or `daytona`, and once per repository for the project's `carry` list (shown to the user); decisions are saved in the pi-sbx config dir, and without an interactive UI the session does not open. An adapter the user typed with `--adapter` never asks.

## Considered Options

- **Reuse Pi's project trust** (`~/.pi/agent/trust.json`): it governs loading `.pi/` resources into the Pi process, a different risk; trusting a repository's extensions says nothing about running it privileged or paying for a remote Sandbox.
- **Ask only when the profile is the project default**: naming a profile with `-P` does not reveal what it does, so an explicit profile asks too.
