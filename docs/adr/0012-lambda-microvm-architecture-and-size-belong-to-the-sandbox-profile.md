# A lambda-microvm Sandbox's architecture and size belong to its Sandbox profile and are part of the Environment key

`lambdaMicrovm.architecture` in the user config chose one architecture for every project, and the Environment key left it out, so flipping it reused the image built for the other one. A Flutter project needs `x86_64` (Google ships no Linux arm64 Android build-tools) while every other project should stay on the cheaper `arm64`. The architecture therefore moves to the Sandbox profile: `"architecture": "arm64" | "x86_64"` at the top level of a `lambda-microvm` profile, `arm64` by default and always for the implicit profile and an ad hoc `--adapter` (which, as in ADR-0011, does not inherit the default profile's settings). For `lambda-microvm` the Environment key ends with the architecture, defaults included, so no image is ever reused across architectures and images built before this change are rebuilt once. The architecture asks no consent: `x86_64` costs about 18% more, within what the per-adapter consent already accepts. The user config no longer holds it; setup stops asking and drops it, and a leftover one is ignored with a warning. Resuming keeps the session's Sandbox (keyed on adapter and profile, never the Environment key), so a changed architecture applies to the next new Sandbox. The Cost estimate reads the architecture from the MicroVM's image version (`cpuConfigurations`), falling back to the image name's suffix, so `prune` prices each Sandbox correctly without a profile.

The size follows the same path (#89): `"memoryMiB"` at the top level of a `lambda-microvm` profile sets the MicroVM's baseline memory (`resources: [{ minimumMemoryInMiB }]` on the image), 2048 by default and always for the implicit profile and an ad hoc `--adapter`, with 1 vCPU per 2048 MiB. The accepted values are 2048, 4096 and 8192, the ones the service accepted when checked (below), not the 6144 the spec first listed. The Environment key ends with `-<architecture>-<memoryMiB>`, defaults included, so two profiles sharing a Sandbox environment but differing in size get different images. Unlike the architecture, a size above the baseline multiplies the bill (8192 MiB is 4 times the price), so a cloned repository must not raise it silently: a new Sandbox of such a profile asks for consent to `size:lambda-microvm:<MiB>` (ADR-0007), showing the size and its multiple of the baseline price, never on reattach. An allowed size covers smaller ones, like an allowed `carry` list covers a shorter one; a larger size asks again. The Cost estimate reads the memory from the image version's `resources` (falling back to the image name's suffix, 2048 for names without one) and charges memory / 2048 vCPUs, the memory itself, and the memory as the snapshot size.

## Considered Options

- **Keep it in the user config**: one setting for every project, the problem itself.
- **A nested `lambdaMicrovm` block in the profile**: a project's `lambdaMicrovm` is already ignored as a security boundary (#35); a top-level field like `idleStopMinutes` keeps that rule simple.
- **A consent for `x86_64`**: the price difference is too small to ask about.
- **No consent for the size**: a repository could quadruple the bill of everyone who opens it.
- **A user-level default size**: not needed yet; the profile is where a project states what its builds need.

## Verification against AWS (2026-12-08, us-east-1)

- The managed base image `arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1` has versions 0 to 4; `ListManagedMicrovmImageVersions` gives `ARM_64` only for 0 to 2 and `ARM_64` plus `X86_64` for 3 and 4. The `1` in the ARN is not a version, so the matcher `/:al2023-1$/` stays.
- `CreateMicrovmImage` with `cpuConfigurations: [{ architecture: "X86_64" }]` and no `baseImageVersion` built the built-in Python environment plus the adapter's layer on base version 4.2 in about 160 s; a MicroVM run from it answered `uname -m` with `x86_64` through the runner. `GetMicrovm` returns the image's ARN, which ends with its name, and `GetMicrovmImageVersion` returns the `cpuConfigurations`. Everything created was deleted.
- The check found two limits the in-memory double did not have. Image names are capped at 64 characters, so `pi-sbx-<64-hex key>` never fit: the adapter now shortens the key's hash to 24 hex characters (96 bits) in the image name, keeping the suffixes, and the double enforces the cap. And lifecycle hooks (`run`, `suspend`, `resume`) require the `ready` image hook to be enabled, which the adapter did not do yet, so the check built its image without hooks; the adapter's own build failed on that (#91, fixed: see below).

## Verification of the size against AWS (2026-12-08, us-east-1)

- `CreateMicrovmImage` on `al2023-1` with `resources: [{ minimumMemoryInMiB }]` (arm64, no hooks) accepted 1024, 2048, 4096 and 8192 and refused 3072, 5120, 6144, 7000, 10240 and 16384 with `ValidationException: The requested memory size of <n> MiB is not supported by base MicroVM image …al2023-1. Supported memory sizes in MiB are: [512, 1024, 2048, 4096, 8192]`. 6144 is refused on `x86_64` too. So 6144 is not offered.
- A 4096 MiB image built and a MicroVM run from it reached `RUNNING`; `GetMicrovmImageVersion` returned `resources: [{ minimumMemoryInMiB: 4096 }]`, and inside it `nproc` answered 8 and `free -m` a total of 16052 MiB, i.e. the 4x burst ceiling above the 2 vCPU / 4096 MiB baseline. Everything created was deleted.
- As for the architecture, the check bypassed the adapter's build, which then failed on the missing `ready` hook; a profile with `memoryMiB` was therefore not run end to end through pi-sbx against AWS until #91 (below).

## Verification end to end through pi-sbx (#91, 2026-12-08, us-east-1)

- The adapter now enables the `ready` image hook (`hooks.microvmImageHooks.ready`) with the lifecycle hooks, on create and update; the service calls `POST /aws/lambda-microvms/runtime/v1/ready` on the hooks port during the build, before the snapshot, and takes the snapshot on 200 (503 means "retry"). The runner already answered any hook with 200 and counts only `run`, `resume` and `suspend`. The in-memory double refuses lifecycle hooks without `ready`, as the service does.
- With the build fixed, the next step failed: `RunMicrovm` refuses an image name (`Malformed ARN - doesn't start with 'arn:'`), unlike the image calls. `create` now looks the name up and passes the image's ARN; the double refuses a name too.
- `pi-sbx -P <profile> -p` on a throwaway project with the built-in Python environment: an `x86_64` profile built its image and ran (`uname -m` answered `x86_64`); a `memoryMiB: 4096` profile, with the size consent, built in about 100 s and ran (`aarch64`, 8 processors, 16052 MiB: the burst ceiling). After the session's suspend and a resume, each runner's `/usage` answered 2 starts, 1 suspend and the seconds on, so the Cost estimate's hooks work. Everything created was deleted.

## Consequences

- Profiles of one repository can differ in architecture and size, and two profiles sharing a Sandbox environment get one image per architecture and size.
- Images built before the size entered the key (`…-<architecture>`) are built again once.
- Old images (from the previous name format) stay in the account; `prune` does not delete images.
