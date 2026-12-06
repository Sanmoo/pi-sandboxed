# The daytona adapter targets Daytona v2

Daytona v2 (`@daytona/sdk` 2.x, `api.daytona.com`) shipped after the `daytona` adapter was written against v0 (`@daytonaio/sdk` 0.x), and a sandbox created on one platform is reachable only through it. Spike #19 re-ran the premises of spike #3 on v2 with `@daytona/sdk` 2.8.0: the build context can be restricted to `.pi-sbx/`, pi-sbx can set the entrypoint, per-command env works, and `dockerd` runs inside the sandbox, as on v0. v2 additionally honours the requested user per sandbox and per command, which v0 ignores. We therefore target v2 and drop v0.

## Consequences

- amd64 only for now: on v2 an arm64 sandbox boots only from the platform's default image; a custom image never leaves `pending`. Not confirmed whether that is temporary capacity or an account limit.
- Image builds need a leaf region (`us-east-ash-1`, not `us`), and an architecture no region serves does not fail: the build stays `pending`. The adapter picks the region from the CPU catalog and enforces its own timeout.
- Commands keep running as root, like the docker adapters, with an explicit `cwd` on every command.
- v2 sandboxes always carry a wall-clock timeout that cannot be disabled; idle stop and the host heartbeat (#20) have to account for it.
