# Each Sandbox environment is its own directory

A repository can now declare several Sandbox profiles, so it needs several Sandbox environments (a lean image for everyday work, one with `dockerd` for `docker-dind` or `daytona`, others for adapters to come). We put each environment in its own `.pi-sbx/<name>/` directory, which is its whole build context, and drop the single `.pi-sbx/Dockerfile` layout without a compatibility path (it was only used while testing).

## Considered Options

- **One image per repository**, whatever the adapter: cheapest, but the image must be the union of every adapter's needs, which breaks as soon as two adapters conflict (architecture, base image, size, no `dockerd`), a real risk for adapters such as a Lambda microVM.
- **Several Dockerfiles in one `.pi-sbx/` directory**, sharing the build context: the Environment key hashes the whole directory, so editing one Dockerfile would rebuild every image, and each adapter would have to learn to pick a Dockerfile by name.

## Consequences

- Adapters and the Environment key are unchanged: a profile only points at another directory.
- Files shared by two environments are duplicated; a symlink out of the directory does not work, as the `daytona` adapter copies links without following them.
- Several profiles may share one environment, so directories are named after the environment, not the profile.
