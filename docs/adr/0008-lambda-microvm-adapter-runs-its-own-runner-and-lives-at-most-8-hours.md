# The lambda-microvm adapter ships its own runner in the image, and a Sandbox lives at most 8 hours

Spike #60 tried AWS Lambda MicroVMs (`@aws-sdk/client-lambda-microvms` 3.1185.0, `us-east-1`) against the Sandbox adapter interface, and it fits. The service has no exec API, though: `SHELL_INGRESS` is documented as development-only, and the only way in is the MicroVM's HTTPS endpoint. The adapter therefore adds a layer to the user's Dockerfile with a static runner of its own (Go, one binary per architecture). The layer sets `USER root`, copies the runner from a reserved `.pi-sbx-runner/` path in the build zip, and makes it the `ENTRYPOINT`. The runner serves `exec`, `send` and `receive` on port 8080 and the lifecycle hooks on 9000. Every piece of the interface worked through it:

- per-command env and `cwd`;
- output streamed as it arrives;
- the exit code;
- abort by closing the request, which kills the process group;
- `tar` in both directions;
- `dockerd` 28 with `additionalOsCapabilities: ["ALL"]`.

`stop` and `resume` map to `SuspendMicrovm` and `ResumeMicrovm`, which take about 1.5 s each and keep disk, processes and running containers. The idle policy suspends a MicroVM after `maxIdleDurationSeconds` without traffic on the endpoint, which covers idle stop. Any request, or output still streaming, counts as traffic, so `keepAlive` is a periodic request to the runner.

## Consequences

- **At most 8 hours per Sandbox.** `maximumDurationInSeconds` is capped at 28 800 and counts suspended time, and termination loses the disk. A Sandbox cannot outlive a working day: once it is gone, `resume` fails and the session needs a new Sandbox.
- **A silent command gets suspended.** An open `exec` that prints nothing does not count as traffic, so the MicroVM was suspended mid-command and the stream was cut. `keepAlive` has to run during every exec, not only between them. The client must treat a stream without the exit frame as an error.
- **Account resources the user prepares once:** an S3 bucket for the build zips and a build role trusted by `lambda.amazonaws.com` with `s3:GetObject` on the bucket. The host identity needs `lambda:` `CreateMicrovmImage`, `UpdateMicrovmImage`, `GetMicrovmImage`, `GetMicrovmImageVersion`, `ListMicrovmImages`, `DeleteMicrovmImage`, `TagResource`, `ListTags`, `RunMicrovm`, `GetMicrovm`, `ListMicrovms`, `SuspendMicrovm`, `ResumeMicrovm`, `TerminateMicrovm`, `CreateMicrovmAuthToken` and `PassNetworkConnector`, `iam:PassRole` on the build role, and `s3:PutObject`/`DeleteObject` on the bucket. That set ran the whole lifecycle under an assumed role with the default credential chain. The Cost estimate (below) adds `pricing:GetProducts`, and `prune`'s deletion of Unused images (#87) adds `ListMicrovmImageVersions` and `DeleteMicrovmImageVersion`.
- **Labels only on images.** `RunMicrovm` takes no tags, so `list` and `prune` find Sandboxes through `ListMicrovms` filtered by the adapter's image names, which `ListMicrovmImages --name-filter` lists.
- **No provider Cost estimate.** No API gives cost per MicroVM, so the adapter computes one from list prices, which `pricing:GetProducts` returns. `us-east-1` baseline: $0.126/h for 2 GB on arm64 and $0.149/h on x86_64, plus snapshot charges of $0.0038/GB written on suspend, $0.0015/GB read on start or resume, and storage. Peak usage above the baseline is billed but not visible.
- **A forgotten MicroVM stops on its own:** the idle policy suspends it, `suspendedDurationSeconds` terminates it, and the 8-hour cap ends everything.
- **Both architectures work.** arm64 is the default; x86_64 needs base image version 3 or later.
- **Build time:** about 100 s per image.
- **Measured from Brazil:** uploads to the endpoint ran at about 0.45 MB/s, against about 1.8 MB/s to S3.

## Considered Options

- **`SHELL_INGRESS` with `CreateMicrovmShellAuthToken`**: documented as unfit for production, and it gives a terminal, not per-command env, exit codes or tar.
- **SSH over WebSocket** (sshd in the image, the approach of another project of the maintainer): it needs `sshd` and `websocat` in the user's image and on the host, and it adds nothing the runner does not already give.
