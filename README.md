# pi-sandboxed

A [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) extension that runs a session's tools, subagents included, inside a Sandbox. See `GLOSSARY.md` for the vocabulary and `docs/adr/` for the decisions.

Status: early, not yet released. The extension is inert unless `PI_SBX=1` (set by `pi-sbx`); with it, the session's file and shell tools run in a Sandbox of the `docker`, `docker-dind`, `daytona` or `lambda-microvm` adapter.

## Install

Install the extension pinned to an exact version, so a new release never changes your sandbox sessions until you choose to, and the `pi-sbx` launcher with the same version:

```sh
pi install npm:pi-sandboxed@<version>   # an exact version, e.g. 1.2.3, never a range
npm install -g pi-sandboxed@<version>   # puts pi-sbx on your PATH
```

## Usage

```sh
pi-sbx [-P <profile> | --adapter docker|docker-dind|daytona|lambda-microvm] [--recreate] [--rebuild] [pi arguments...]
```

`pi-sbx` starts `pi` with `PI_SBX=1`, what you typed in `PI_SBX_PROFILE` (`-P`, `--profile x` or `--profile=x`) `PI_SBX_ADAPTER` (`--adapter`) and `PI_SBX_RECREATE` (`--recreate`), and sandbox sessions stored in `<pi agent dir>/sbx-sessions` (so plain `pi -c` never reopens one). Every other argument (`-c`, `--session`, `--resume`, `-p`, a prompt) goes to `pi` unchanged. `-P` and `--adapter` together are an error. Run from a Pi session's shell (the agent's `bash` tool, which sets `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL`), `pi-sbx` gives the new session that session's model (`--model <provider>/<model>`) and thinking level (`--thinking <level>`). A typed flag wins for its field: `--model`, `--provider` or `--models` for the model, `--thinking` or a `--model <id>:<level>` for the thinking level. A resumed or forked session (`-c`, `-r`, `--session`, `--fork`) keeps its own model and thinking level.

### Sandbox profiles

A repository declares its Sandbox profiles in `.pi-sbx/config.json` (strict JSON): each picks an adapter and, optionally, a Sandbox environment, a directory name under `.pi-sbx/`.

```json
{
  "default": "local",
  "profiles": {
    "local": { "adapter": "docker", "environment": "lean" },
    "dind": { "adapter": "docker-dind", "environment": "dockerd" },
    "remote": { "adapter": "daytona", "environment": "dockerd", "idleStopMinutes": 20 },
    "android": { "adapter": "lambda-microvm", "environment": "android", "architecture": "x86_64", "memoryMiB": 4096 }
  }
}
```

`pi-sbx` opens the `default` profile (with a single profile, that one; several profiles need a `default`), and `pi-sbx -P <profile>` another. `--adapter <x>` alone opens the default profile's environment with adapter `x`. Without `.pi-sbx/config.json` the adapter is `adapter` from `~/.config/pi-sbx/config.json` (`$XDG_CONFIG_HOME/pi-sbx`, or `$PI_SBX_CONFIG_DIR`), else `docker`, unless `--adapter` names one. The status line shows the profile and its adapter in parentheses (`sbx · local (docker) · running`), the adapter alone when it repeats the profile's name. A profile's `idleStopMinutes` (minutes without session activity before the Sandbox is stopped, default 10) overrides the one in your `config.json` for adapters that stop an idle Sandbox (`daytona`, `lambda-microvm`); the others ignore it. A `lambda-microvm` profile's `architecture` picks its MicroVM's architecture: `arm64` (the default) or `x86_64` (for tools with no Linux arm64 build, such as Android's build-tools); the implicit profile and an ad hoc `--adapter lambda-microvm` are always `arm64`. Its `memoryMiB` sets the MicroVM's baseline memory: 2048 (the default, and always for the implicit profile and an ad hoc `--adapter lambda-microvm`), 4096 or 8192, the sizes the service accepts up to its 8 GB baseline (6144 is refused by the service); the vCPUs follow at 1 per 2048 MiB, and the MicroVM can burst above that baseline. An invalid config (bad JSON, unknown adapter, missing `default` or profile, an environment without a Dockerfile, an `idleStopMinutes` that is not a positive number, an `architecture` other than `arm64` or `x86_64`, a `memoryMiB` other than 2048, 4096 or 8192, or either on a profile of another adapter) keeps the session from opening, with the cause and a non-zero exit.

A cloned repository's config should not run you privileged or bill you without asking: when the profile (the default or `-P`) picks `docker-dind` (a `--privileged` container on your machine) or `daytona` or `lambda-microvm` (remote, billed, the checkout leaves your machine), pi-sbx asks once per repository root and adapter before creating or reattaching the Sandbox. The answer, yes or no, is saved in `<config dir>/consent.json` as `{"<repository root>": {"adapter:<adapter>": true}}`; edit or delete an entry to change it. Refusing, or having refused, keeps the session from opening with a non-zero exit, and nothing is created. Without an interactive UI (e.g. `pi-sbx -p`) and no saved answer the session does not open either; the message says how to allow it. An adapter you type with `--adapter`, and `docker`, never ask. A profile whose `memoryMiB` is above 2048 also asks, when it creates a new Sandbox (never on reattach), showing the size and its multiple of the baseline price (8192 MiB costs 4 times as much); the answer is saved as `"size:lambda-microvm:<MiB>"`, and an allowed size covers smaller ones while a larger one asks again. Refusing or a missing UI keeps the session from opening the same way. The `architecture` asks nothing.

A resumed session (`-c`, `--session`, `--resume`) reopens the Sandbox of the profile it was created with, even if the project's `default` changed since; editing that profile's environment, its `architecture` or its `memoryMiB`, does not replace it: the change applies to the next new Sandbox (`--recreate` or a new session). Typing the same `-P` (or `--adapter`) again also reattaches it, but a different one (another profile, even on the same adapter, or another adapter) keeps the session from opening: add `--recreate` to replace the session's Sandbox with a new one of the profile you chose. The agent is told the old Sandbox's state was lost, and the old Sandbox, which no session reattaches any more, is left stopped: an Orphaned Sandbox that `pi-sbx prune` removes. If the recorded profile is no longer in `.pi-sbx/config.json`, the session does not open either; choose another with `-P <profile> --recreate`. A recorded Sandbox that no longer exists is replaced without `--recreate`. Sessions recorded before profiles existed reattach by their recorded adapter.

A new Sandbox gets your checkout plus the `carry` paths (ignored files copied anyway, e.g. `[".codegraph"]`), then runs `postCopy` in `/workspace` (e.g. `"npm ci"`). Both can be set in your `config.json` and at the top of `.pi-sbx/config.json`: the paths of both enter, each once, and your `postCopy` runs before the project's, each on its own log line; a failing `postCopy` is only a warning. A profile can declare its own `carry` and `postCopy` too: its `carry` is added to the top-level one, each path once, and its `postCopy` replaces the top-level one (`""` runs none), still after yours; a profile without them uses the top-level ones. An ad hoc `--adapter` gets only the top-level `carry` and `postCopy` (see ADR-0011). A reattached Sandbox gets neither. Before a new Sandbox receives the project's `carry` (the top-level paths plus the profile's), pi-sbx shows the list and asks once per repository root, saved in `consent.json` like the adapter answer; a list with a path you have not allowed asks again, while one that only drops paths from an allowed list does not, and refusing or a missing UI keeps the session from opening the same way. The project's `postCopy` runs inside the Sandbox and does not ask. A `carry` that is not a list of paths, or a `postCopy` that is not a string, at the top or in a profile, is an invalid config.

### Sandbox environment

The Sandbox image is built from the profile's environment, `.pi-sbx/<environment>/Dockerfile`; for a profile without `environment` (or without a project config), from the first of: your default environment, the `<config dir>/environment/` directory (its `Dockerfile`; a notice says it is used); the minimal built-in one (`environment/`, or `environment-dockerd/` for adapters that need `dockerd`, so `docker-dind` works on first use, or `environment-python/` for `lambda-microvm`). Only that directory is the build context, and the Dockerfile is built as-is, so profiles naming the same environment share its image. The image is reused until a file in the directory changes; `--rebuild` builds the profile's image again, pulling the base image. A `.pi-sbx/Dockerfile` directly in `.pi-sbx/` (the old layout) is an error: move it to `.pi-sbx/<name>/` and declare a profile with `"environment": "<name>"`. A new Sandbox must provide `sh`, `bash`, `git`, `tar`, `find` and `grep` (plus `dockerd` for `docker-dind` and `daytona`, `python3` for `lambda-microvm`), or the session does not open.

Your other Pi extensions stay active on the host in sandbox mode, and some rewrite `bash` commands before they run (for example, `pi-rtk-optimizer` turns `git status` into `rtk git status`). The rewritten command runs in the Sandbox, so any binary an extension inserts must be in the Sandbox image: install it in the Sandbox environment's Dockerfile (`.pi-sbx/<environment>/Dockerfile` or your default environment). A `bash` result that fails with `command not found` names the binary missing from the Sandbox and points there.

If setting up a new Sandbox fails (image build, Contract check, checkout copy), the failing step and its cause are shown, the session does not open and `pi-sbx` exits non-zero. A Sandbox that becomes unreachable later (stopped, crashed) leaves the session open, but its tools refuse to run until you reopen it.

The skills Pi loads, and Pi's own documentation (`README.md`, `docs/`, `examples/`) when the system prompt points the agent at it, are copied into the Sandbox at the same paths (symlinks followed) before the agent runs, so the agent can read them and run their scripts there; with a remote adapter such as `daytona` they leave your machine.

### Commits made in the Sandbox

After every turn, new commits in the Sandbox are fetched into your repository as `refs/sbx/<session>/<branch>`, which git resolves as `sbx/<session>/<branch>` (`git log sbx/<session>/<branch>`, `git cherry-pick sbx/<session>/<branch>`). They are never branches, so your checkout and branches are left alone. Credentials in your `origin` URL are not copied into the Sandbox. A new Sandbox's repository gets your `user.name` and `user.email` (as git resolves them in your checkout), so the agent's commits carry your identity.

### GitHub credential

A checkout whose `origin` is on GitHub needs a token: without one the session does not open and points to `pi-sbx github-setup` (ADR-0005). Other origins need none. The Sandbox has no SSH key, so an SSH GitHub `origin` (`git@github.com:…`) is reached there over HTTPS with the token; the stored remote URL is unchanged. Run `pi-sbx github-setup` in the checkout. It opens (and prints) GitHub's fine-grained token page prefilled with a name, 90-day expiry and the permissions the agent needs: contents, pull requests, issues, actions and workflows write (push, PRs and reviews, commenting on and labelling issues, rerunning jobs, pushing workflow files); metadata read is implied. Fine-grained tokens cannot hold the checks permission, so `gh pr checks` shows check runs only on public repositories. GitHub cannot preselect the repository: under "Repository access" choose "Only select repositories" and pick yours. Paste the token (it is not shown); it is checked against the repository with requests that change nothing, and saved in `<config dir>/github/<owner>/<repo>` (owner-only) only when nothing is missing. Otherwise the message lists what is. `PI_SBX_GITHUB_API` overrides the API URL (tests use a local fake).

### Adapters

- `docker`: an unprivileged container without the host's Docker socket.
- `docker-dind`: the same, but `--privileged`, with the image's own `dockerd` started after the Sandbox is created (and on every resume), so the agent can build and run containers. The inner daemon's data lives in an anonymous volume removed with the Sandbox. A privileged container is not an isolation boundary against a hostile agent; use it only when the task needs Docker.
- `daytona`: a remote Sandbox on [Daytona](https://www.daytona.io) v2 (`api.daytona.com`, `@daytona/sdk`), created from an image named `pi-sbx-<Environment key>` that is built from the Sandbox environment the first time it is used (only the environment directory is uploaded as build context; pi-sbx sets the entrypoint). It needs a Daytona API key on your machine: `DAYTONA_API_KEY`, else the content of `<config dir>/daytona-api-key` (keep it owner-only: `install -m 600 /dev/stdin ~/.config/pi-sbx/daytona-api-key`, paste the key, Ctrl-D); without either the session does not open. The key is used only by pi-sbx on your machine and never enters the Sandbox. Daytona runs custom images on `linux/amd64` only, so the environment's base image needs an amd64 variant; pi-sbx builds in a region that serves amd64 (read from Daytona's CPU catalog) and gives up on a build that has not finished after 15 minutes. Commands run as root, and Daytona starts the image's `dockerd` on create and on every resume. The Sandbox stops when the session ends (see [Removing Sandboxes](#removing-sandboxes)), and also after 10 minutes without session activity (`idleStopMinutes` of the profile, else of your `config.json`): no prompt submitted, no `!` command, and no agent run in progress, the root's or any subagent's, foreground or background (a run waiting on a dialog you have not answered does not count). Pi stays open and the status line shows `stopped (idle)`; the next prompt, `!` command or answered dialog starts it again (`resuming`, then `running`) while the model writes its first response. Files are kept, but processes running in the Sandbox (a dev server, a background job) end, and the agent is told so in its next run. A long command is never stopped: it is activity while it runs. While the Sandbox is in use, pi-sbx tells Daytona every fifth of that interval, so Daytona's own idle stop, with the same interval, applies only if `pi` crashes or loses the network (the disk is kept, compute is no longer billed). Daytona v2's wall-clock timeout, which cannot be disabled, is set to twice the interval and pushed back by the same heartbeat. A command, upload or download that finds the Sandbox stopped starts it again (waiting for its `dockerd`) and then runs; if it cannot be started, the tool refuses as for any unreachable Sandbox. A Sandbox still stopping or starting is waited for first, and operations arriving together share one start. pi-sbx does not use Daytona's `wakeOnRequest`: its contract does not say a request waits until the Sandbox (and its `dockerd`) is up, while an explicit start does. Sandboxes created by the earlier Daytona v0 adapter (`@daytonaio/sdk`) are not visible to v2, so `pi-sbx prune` does not see them: delete them in the old Daytona dashboard. Command output arrives when the command ends, not as it runs. The status line also shows the Sandbox's Cost estimate, Daytona's own estimate of what it has cost over its whole life (running, stopped disk and region price multiplier included) at list price before credits, refreshed every 5 minutes: `sbx · daytona · running · ~$0.02`, `<$0.01` below one cent, nothing until Daytona has a first figure (several minutes after creation). It needs the `read:spending` scope on the API key; without it you are warned once and the status line shows `cost: needs read:spending`.
- `lambda-microvm`: a remote Sandbox in an AWS Lambda MicroVM (Firecracker; ADR-0008), in your AWS account. Run `pi-sbx lambda-microvm-setup` once first: it shows the account and region of your current AWS credentials (the SDK's default chain: `AWS_PROFILE`, `AWS_REGION`, …), creates or reuses a private bucket `pi-sbx-<account>-<region>` (build zips expire after a day) and the build role `pi-sbx-microvm-build` (trusted by `lambda.amazonaws.com`, `s3:GetObject` on that bucket only), checks your permissions (printing the minimal policy when some are missing, or when a setup step is denied) and saves `lambdaMicrovm` (`region`, `bucket`, `buildRoleArn`) in your `config.json`. Run it again to repair a partial setup. The architecture is the profile's `architecture` (see [Sandbox profiles](#sandbox-profiles)), not a setup choice: an `architecture` left in `lambdaMicrovm` by an older setup is ignored, with a warning whenever the adapter is `lambda-microvm`, until you run the setup again, which drops it. Without that block `--adapter lambda-microvm` does not open the session and says to run the setup; a `lambdaMicrovm` block in a project's `.pi-sbx/config.json` is ignored with a warning, so a cloned repository cannot point the adapter at someone else's resources. Credentials stay on your machine and never enter the Sandbox. The image, named `pi-sbx-<Environment key>` (its hash shortened to fit the service's 64 characters, its architecture and memory at the end), is built by the service from a zip of the Sandbox environment directory uploaded to the bucket (deleted after the build) and reused until the environment, the architecture or the memory changes (images built before they were part of the name are built again once); pi-sbx appends a layer that runs its Python runner as root as the entrypoint, so the environment needs `python3` (the build fails naming it otherwise) and its own `USER` or `ENTRYPOINT` do not matter. A build takes about 100 s. The MicroVM's idle policy suspends it after `idleStopMinutes` (at least 1 minute) without requests; while the session holds it, pi-sbx pings its runner every fifth of that time, so a command that prints nothing for long is not suspended mid-run, and an exec cut short without an exit code is an error, never a success. After an idle stop the next use resumes it with its files and processes. The MicroVM is suspended when the session ends and lives at most 8 hours from its creation: time suspended, between sessions or idle, counts toward the 8 hours. 30 and 5 minutes before the end, you get a warning and the agent a message to commit and push. Once it has ended, the next use in the session creates a new Sandbox from the checkout, which a later resume reattaches, and you and the agent are told the old one's state was lost; the session stays open. That use is not run again in the new Sandbox (a command cut at the end may have run in part): it fails saying so, for the agent to issue it again. `pi-sbx prune` terminates the suspended ones it targets (it skips this adapter when `lambdaMicrovm` is not configured). No AWS API gives a MicroVM's cost, so the Cost estimate is computed: the seconds it ran (counted by the runner; suspended time does not count) at the list price of its baseline memory and 1 vCPU per 2048 MiB of it for its architecture, both read from its MicroVM image (so `pi-sbx prune` needs no profile), plus snapshot reads and writes of its baseline memory, from the Price List API. That needs `pricing:GetProducts`, part of the policy setup prints; without it the status line says `cost: needs pricing:GetProducts`.

### Removing Sandboxes

```sh
pi-sbx prune [--all | <id>...] [--yes]
```

A quit session leaves its Sandbox stopped, for a resume to reattach. `pi-sbx prune` looks at the Sandboxes of every adapter reachable from your machine (one that cannot list is skipped) and classifies each through a registry pi-sbx keeps in `<config dir>/sandboxes/`, one file per Sandbox written by the session holding it:

- **in use**: running, or held by a `pi` still open (after an Idle stop too). Never removed, by any form.
- **Orphaned**: no session would reattach it any more: every session that used it is gone (or never had a session file), or replaced it (`--recreate`, a replacement after it ended). `pi-sbx prune` removes these.
- **Resumable**: stopped, and a session would still reattach it on `-c`/`--resume`, however old. Only `--all` or its id removes it.
- **unknown owner**: not in the registry (created before it, or on another machine). Only `--all` or its id removes it.

`pi-sbx prune <id>...` removes exactly those Sandboxes; an id in use, or one no adapter lists, is an error and nothing is removed. Every form first lists what it would remove, grouped by repository: adapter, id, class, sessions, last use, the Cost estimate on charging adapters (left out when its lookup fails) and `uncommitted changes at the last turn` when the last turn left some. Then it asks, and removes nothing unless you answer yes; `--yes` skips the question. Without a terminal and without `--yes` it prints the list, removes nothing and exits non-zero. With nothing to remove it says so and exits 0. Right before each removal it reads the Sandbox's state and registry entry again, and skips with a warning one taken into use meanwhile. A failed removal makes the exit non-zero. Registry entries of removed Sandboxes, and of Sandboxes their adapter no longer lists, are deleted.

## File transfer

The agent can ask to move files between your computer and the Sandbox, and you approve each request, change its path, or decline:

- `request_upload` copies a host file or directory (relative to your working directory) into a Sandbox directory (default `/workspace`). The dialog shows the agent's reason.
- `offer_download` copies a Sandbox file or directory into a host directory (default your working directory). An existing host path is replaced only after a second confirmation. Links and special files from the Sandbox are dropped, and setuid and group/world-write bits are cleared.

Without an interactive session (print mode) there is nobody to approve, so both tools refuse. You can move files yourself with `/sbx-upload <host path> [sandbox dir]` and `/sbx-download <sandbox path> [host dir]` (quote paths with spaces).

Subagents' requests are approved in your session. pi-subagents gives a child only the tools its agent type lists, so children of the default types (`general-purpose`, `Explore`, `Plan`) do not have these tools at all. To let a custom agent request transfers, list them in its frontmatter: `tools: read, bash, request_upload, offer_download`.

## Host commands

Some actions fail in the Sandbox because its credentials are scoped down on purpose (e.g. `gh repo edit` gets HTTP 403). For those, the agent can ask to run one bash command on your computer with `host_bash`, giving the command and a reason. The dialog shows the reason, the host directory and the full command, with control characters and ANSI escapes shown escaped; you **Approve**, **Edit command** (submitting it empty declines) or **Decline**. Each approval covers that single call.

An approved command runs in the directory where you opened Pi, with the full environment of the Pi process (your tokens, your `PATH`), and the agent gets its output and exit code, plus the command that ran if you edited it. That checkout is not the Sandbox's `/workspace`: uncommitted Sandbox changes do not exist there. Aborting the run while the dialog is open runs nothing. The command, your decision and the result are recorded in the session file like any tool call.

Like the transfer tools, `host_bash` refuses without an interactive session, approves subagents' requests in your session, and is absent from children of the default agent types; list it in a custom agent's frontmatter (`tools: read, bash, host_bash`) to let that agent ask. Outside sandbox mode the tool does not exist: `bash` already runs on the host there.

## Development

Requires Node ≥ 22.18 (runs TypeScript directly).

```sh
npm install
npm test           # fast tier: offline Seam 1 sessions over a temp-dir double adapter
npm run test:slow  # slow tier: real adapters (Docker)
npm run test:daytona  # opt-in, outside the gate: the daytona adapter against the real API (needs DAYTONA_API_KEY or the key file; costs money)
npm run typecheck
```

## Contributing

Report bugs and propose changes in [GitHub Issues](https://github.com/Sanmoo/pi-sandboxed/issues). Changes land through pull requests against `main`, which is protected. Before opening one, run `npm test` and `npm run typecheck` (see **Development**).

## License notices

`src/adapters/daytona.ts` contains code derived from `@daytona/pi` (Apache-2.0); see `NOTICE` and `LICENSES/Apache-2.0.txt`.
