# pi-sandboxed

A [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) extension that runs a session's tools, subagents included, inside a Sandbox. See `GLOSSARY.md` for the vocabulary and `docs/adr/` for the decisions.

Status: early. The extension is inert unless `PI_SBX=1`; with it, `bash` runs through the Sandbox adapter selected by `PI_SBX_ADAPTER` (default `docker`, not implemented yet, so every command fails closed).

## Usage

```sh
pi-sbx [--adapter docker|docker-dind|daytona] [--rebuild] [pi arguments...]
```

`pi-sbx` starts `pi` with `PI_SBX=1`, the chosen adapter in `PI_SBX_ADAPTER`, and sandbox sessions stored in `<pi agent dir>/sbx-sessions` (so plain `pi -c` never reopens one). Every other argument (`-c`, `--session`, `--resume`, a prompt) goes to `pi` unchanged. Without `--adapter`, the adapter is `adapter` from `~/.config/pi-sbx/config.json` (`$XDG_CONFIG_HOME/pi-sbx`, or `$PI_SBX_CONFIG_DIR`), else `docker`.

### Sandbox environment

The Sandbox image is built from the first of: the repository's `.pi-sbx/Dockerfile`; your default environment, `<config dir>/environment/Dockerfile` (with a notice); the minimal built-in one (`environment/`, or `environment-dockerd/` for adapters that need `dockerd`, so `docker-dind` works on first use). Only that directory is the build context, and the Dockerfile is built as-is. The image is reused until a file in the directory changes; `--rebuild` builds it again, pulling the base image. A new Sandbox must provide `sh`, `bash`, `git`, `tar`, `find` and `grep` (plus `dockerd` for `docker-dind` and `daytona`), or the session does not open.

### Adapters

- `docker`: an unprivileged container without the host's Docker socket.
- `docker-dind`: the same, but `--privileged`, with the image's own `dockerd` started after the Sandbox is created (and on every resume), so the agent can build and run containers. The inner daemon's data lives in an anonymous volume removed with the Sandbox. A privileged container is not an isolation boundary against a hostile agent; use it only when the task needs Docker.

## Development

Requires Node ≥ 22.18 (runs TypeScript directly).

```sh
npm install
npm test           # fast tier: offline Seam 1 sessions over a temp-dir double adapter
npm run test:slow  # slow tier: real adapters (Docker)
npm run typecheck
```
