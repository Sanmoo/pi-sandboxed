# The lizard adapter builds its image inside a Lizard Sandbox, snapshots it, and runs commands in a chroot through the runner

Spike #105 checked the premises of spec #104 against Lizard Sandboxes (`@lizard-build/sdk` 1.0.34, trial account, `us-east-1`, size `small`, from Brazil). The adapter is viable, and the proposed design holds with one change. Lizard takes no custom image, so the image becomes a **snapshot** of a `base` Sandbox that holds the Sandbox environment's root filesystem under `/img/<key>`. Commands run in a `chroot` there, through the `lambda-microvm` Python runner (ADR-0009), which is published with `exposePort` and guarded by the Sandbox's access token.

The change: the `base` template already runs `dockerd` (Docker 29.10). The image is therefore **built inside a build Sandbox**, not on the host. The adapter sends the environment directory (the build context), runs `docker build` there, and runs `docker export` into `/img/<key>`. Then it removes the Docker image and the build cache, snapshots the Sandbox and kills it. The host needs neither Docker nor the upload of a root filesystem, which ran at about 2.5 MB/s from Brazil (444 MB compressed took 168 s).

The rest of the interface fits:

- per-command env and `cwd`;
- output streamed as it arrives;
- the exit code;
- `tar` both ways (`/send`, `/receive`);
- commands longer than the native exec's 600 s ceiling;
- `git`, HTTPS, and `npm install` inside the `chroot`.

## Consequences

- **Abort is explicit.** Closing the request does not reach the runner: Lizard's port proxy keeps the upstream connection open over both HTTP/1.1 and HTTP/2, and the process group was still alive 30 s later. The runner must offer a kill route (for example, an id per exec and `POST /kill?id=`). Killing the group through the native exec (`kill -KILL -- -<pgid>`) also works.
- **The proxy holds the response headers until the first body byte.** A command silent for 700 s got its headers after 700 s. The runner should send a frame as soon as the command starts (the pid fits). The client must disable its own timeouts: undici's default 300 s `headersTimeout` cut one test.
- **No ceiling through the runner.** A silent 700 s command and a 720 s command printing every 10 s both finished. The native exec was killed at 600 s even with `timeoutMs: 700000` (`exitCode` -1, no error). The adapter uses the native exec only for short calls: to start the runner and to mount.
- **Pause and resume keep files only.** A resume boots the VM fresh: no processes, no mounts. The adapter must bind the root on itself (so the `chroot`'s `/` is a mount point, which `bwrap` needs), then mount `/proc`, `/sys` (rbind) and `/dev` (rbind) again, copy `/etc/resolv.conf` into the root, and start the runner with `setsid nohup chroot … python3 /runner.py`. The runner answered 0.7 s after a resume and 1.3 s after a restore. The published port survives a pause: same hostname, still listed in `exposedPorts`, 404 while paused.
- **The deadline stops during a pause.** While paused, `endAt` is `null`, and a resume pushes it out by the time spent paused. `setTimeout(ms)` sets the remaining lifetime from now, so it serves as a moving deadline. On the trial, it cannot go past one hour of life (403 `TRIAL_SANDBOX_LIFETIME`), so `keepAlive` must cap the value and give up quietly there.
- **Size is not part of the Environment key.** A snapshot taken since 2026-11-11 restores at any size: one taken from a `small` Sandbox came back as `mini` with 1 vCPU and 2 GB. The adapter passes the profile's `size` at restore. The region stays in the snapshot's identity, because a snapshot restores only in its own region and project.
- **Ownership.** `create({ snapshotId, metadata })` restores with `metadata`. It survives pause and resume, and `getInfo` returns it, but `list` does not (the SDK's comment says otherwise). Sandboxes have random IDs and no name. The adapter therefore relies on the local registry (ADR-0010) and on `getInfo` to confirm a Sandbox, as `lambda-microvm` does. Snapshots have names and no metadata, so the adapter's prefix in the name is what marks them.
- **Cost estimate without a table.** `getInfo` and `list` return `pricePerHour` and `size`, so the adapter needs no hardcoded price table. Paused time bills the disk at $0.14/GB-month. The only cost API (`/api/billing/summary`) gives totals per project, not per Sandbox, so the per-Sandbox estimate is still computed.
- **The trial limits shape errors, not the design.** One Small, two Mini and two Nano at a time; 6 starts per minute, 30 per hour, 100 per day and 50 Small in total; US regions; 1 h of life. The build Sandbox uses the Small slot, so an image build fails with `TRIAL_SIZE_RUNNING` while a Small session runs. The error message must say so.
- **Server-side idle pause stays off.** `idleTimeoutMs` works on the trial, but it paused a Sandbox at about 120 s (with 60 s set) while a silent command ran through the runner. The host's Idle stop stays, as with `lambda-microvm` (ADR-0008).

## Implementation notes

- **The root filesystem is at the fixed `/img/rootfs`, not `/img/<key>`.** Each snapshot holds one root filesystem, so a per-key path adds nothing.
- **The snapshot name carries the identity.** It is `pi-sbx-<Environment key>-<region>`, the key's 64-character hash shortened to 24. The region enters the identity through that name, not through `environmentKey()`, which stays the same for every adapter.

## Correction: pivot_root instead of chroot (#131)

The runner no longer runs in a `chroot`. The kernel refuses `CLONE_NEWUSER` to a process whose root is not its mount namespace's root, so `unshare -U` and `bwrap --unshare-user` failed with `Operation not permitted`, while both work outside the `chroot` in the same Sandbox. Each start now runs the launcher under `unshare -m`: it makes the mounts private, `pivot_root`s into `/img/rootfs` and detaches the old root. This replaces the `chroot` wherever the text above says how commands run.

The mounts on the root filesystem are made before, as before, and the snapshot does not change. The launcher, already loaded from the `base` template, detaches the old root with `umount2` and removes its directory itself, so the image needs neither `umount` nor `rmdir`.

## Measurements (2026-12-11)

| What | Result |
| --- | --- |
| `base` | Alpine 3.24, kernel 6.1, x86_64, root with every capability; `bash`, `tar` (busybox), `python3` 3.11, `git`, `curl`, `docker` and a running `dockerd`; 2 vCPU, 4 GB, 17.5 GB free of 20 GB |
| Create `base` | 2.0 s; native exec round trip 0.14 s |
| Build inside | Built-in Python environment 6 s; `node:22-bookworm` + `python3` 36 s, plus 13 s of `docker export` (1.1 GB) |
| Build on the host and upload | `fs.write` (base64 JSON): 28 MB in 14.5 s, 64 MB in 29 s, 128 MB failed. Runner `/send`: 444 MB in 168 s. The native exec takes no stdin. |
| Snapshot | 26 s and 81 s for 1.6 GB used; restore 1.3 s (1.8 s as `mini`) |
| Pause / resume | 1.4 s / 1.6–1.7 s until `paused` / `running` |
| `chroot` | `/proc`, `/sys`, `/dev`, DNS, `git clone`, HTTPS, and `npm install` working in Alpine and Debian roots |
| Prices (per hour) | nano $0.00405, mini $0.0081, small $0.0162, medium $0.0324, large $0.0648, big $0.1296; paused disk and snapshots $0.14/GB-month |
| Spike cost | about $0.01 by `/api/billing/summary`; everything created was deleted |

## Considered Options

- **`docker build` on the host and upload of the rootfs** (spec #104 as written, which left the build inside Lizard out of scope because nothing suggested Docker there): it works through the runner, but it needs local Docker and spends minutes uploading a large image over a home link.
- **Commands in a Docker container instead of a `chroot`**: `dockerd` is there, but a container dies at every pause and keeps its state in Docker's storage. The `chroot` was tested end to end and needs nothing running besides the runner.
- **Native exec for everything**: it has the 600 s ceiling, no stdin, and output delivered line by line only while the call lasts.
- **`onTimeout: 'pause'` as the safety net for a lost host**: refused on the trial (`TRIAL_ON_TIMEOUT_PAUSE`), and a paused Sandbox never expires, so a lost host would leave its disk billed forever. The moving deadline with `delete` covers spec #104's story 27.

## Amendment: commands run as the Dockerfile's USER (#132)

`docker export` drops the image's `USER` too, so everything ran as root and tests expecting "permission denied" failed. The build now records `USER` beside `ENV` and has the runner check it in the root filesystem (a name the image lacks fails the build) and give it `/workspace`. The launcher hands it to the runner, which stays root: each command switches to the user's uid, gid, groups and `HOME`, and what `/send` creates is chowned to it, while a directory that was there keeps its owner. To know which is which, the runner keeps the archive on disk and lists it before extracting. `/receive` still reads as root. A snapshot built before has neither the record nor this runner, so it runs as root until `--rebuild`. The `lambda-microvm` adapter sets no user and behaves as before.

## Sandboxed subagents (#136)

Sandboxes of this adapter may also belong to a Sandboxed subagent, one per agent, opened and stopped by its Orchestrator session (ADR-0016).
