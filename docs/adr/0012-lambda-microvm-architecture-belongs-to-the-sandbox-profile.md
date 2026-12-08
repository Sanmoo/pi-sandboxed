# A lambda-microvm Sandbox's architecture belongs to its Sandbox profile and is part of the Environment key

`lambdaMicrovm.architecture` in the user config chose one architecture for every project, and the Environment key left it out, so flipping it reused the image built for the other one. A Flutter project needs `x86_64` (Google ships no Linux arm64 Android build-tools) while every other project should stay on the cheaper `arm64`. The architecture therefore moves to the Sandbox profile: `"architecture": "arm64" | "x86_64"` at the top level of a `lambda-microvm` profile, `arm64` by default and always for the implicit profile and an ad hoc `--adapter` (which, as in ADR-0011, does not inherit the default profile's settings). For `lambda-microvm` the Environment key ends with the architecture, defaults included, so no image is ever reused across architectures and images built before this change are rebuilt once. The architecture asks no consent: `x86_64` costs about 18% more, within what the per-adapter consent already accepts. The user config no longer holds it; setup stops asking and drops it, and a leftover one is ignored with a warning. Resuming keeps the session's Sandbox (keyed on adapter and profile, never the Environment key), so a changed architecture applies to the next new Sandbox. The Cost estimate reads the architecture from the MicroVM's image version (`cpuConfigurations`), falling back to the image name's suffix, so `prune` prices each Sandbox correctly without a profile.

## Considered Options

- **Keep it in the user config**: one setting for every project, the problem itself.
- **A nested `lambdaMicrovm` block in the profile**: a project's `lambdaMicrovm` is already ignored as a security boundary (#35); a top-level field like `idleStopMinutes` keeps that rule simple.
- **A consent for `x86_64`**: the price difference is too small to ask about.

## Verification against AWS (2026-12-08, us-east-1)

- The managed base image `arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1` has versions 0 to 4; `ListManagedMicrovmImageVersions` gives `ARM_64` only for 0 to 2 and `ARM_64` plus `X86_64` for 3 and 4. The `1` in the ARN is not a version, so the matcher `/:al2023-1$/` stays.
- `CreateMicrovmImage` with `cpuConfigurations: [{ architecture: "X86_64" }]` and no `baseImageVersion` built the built-in Python environment plus the adapter's layer on base version 4.2 in about 160 s; a MicroVM run from it answered `uname -m` with `x86_64` through the runner. `GetMicrovm` returns the image's ARN, which ends with its name, and `GetMicrovmImageVersion` returns the `cpuConfigurations`. Everything created was deleted.
- The check found two limits the in-memory double did not have. Image names are capped at 64 characters, so `pi-sbx-<64-hex key>` never fit: the adapter now shortens the key's hash to 24 hex characters (96 bits) in the image name, keeping the suffixes, and the double enforces the cap. And lifecycle hooks (`run`, `suspend`, `resume`) require the `ready` image hook to be enabled, which the adapter does not do yet, so the check built its image without hooks; the adapter's own build still fails on that (tracked separately).

## Consequences

- Profiles of one repository can differ in architecture, and two profiles sharing a Sandbox environment get one image per architecture.
- Old images (from the previous name format) stay in the account; `prune` does not delete images.
