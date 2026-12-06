---
status: accepted (supersedes the runner language in ADR-0008)
---

# The lambda-microvm runner is a Python script, and `python3` joins that adapter's Contract

ADR-0008 had the runner as a static Go binary, one per architecture, which would put compiled artifacts in the repository and the npm package. Triage of #35 chose a single standard-library-only Python 3 script instead, shipped as source, so the `lambda-microvm` adapter declares `python3` in its Contract (as `docker-dind` does `dockerd`) and gets a built-in environment with it. The rest of ADR-0008 stands.

## Consequences

- **The Contract is checked at build, not only by `exec`.** Without `python3` the runner never starts, so the `exec`-based Contract check could not run; the adapter's layer fails the build with a message naming the missing tool.
- **The runner is PID 1.** It forks: the parent only reaps orphans and forwards signals, the child serves HTTP; no tini is added to the user's image.
- **About 45 MB more** on images that lack Python.

## Considered Options

- **Go binary per architecture** (ADR-0008): no interpreter needed, but compiled artifacts in the repository and a cross-compiling release step.
- **Node**: same language as pi-sbx, but a larger binary and less common in third-party images.
