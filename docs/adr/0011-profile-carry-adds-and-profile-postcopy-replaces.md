# A profile's carry adds to the project's, its postCopy replaces the project's, and an ad hoc --adapter inherits neither

A Sandbox profile can declare its own `carry` and `postCopy`. The profile's `carry` is added to the project's top-level `carry` (and the user's), each path once, because carried paths only accumulate: a profile that needs `node_modules` still wants the shared `.codegraph`. The profile's `postCopy` replaces the project's top-level one, and `""` runs none, because the commands do not compose: the project's `npm ci` deletes `node_modules` first, undoing what the profile carried for an incremental install. The user's `postCopy` still runs first, whatever the profile. An ad hoc `--adapter` keeps the default profile's environment but gets only the top-level `carry` and `postCopy`, as it already ignores that profile's `idleStopMinutes`: paths meant for the default profile's adapter (such as a host `node_modules` built for the host's platform) must not reach another adapter.

## Considered Options

- **Run both `postCopy` commands** (project, then profile): `npm ci` would delete the carried `node_modules` before the profile's install.
- **A persistent npm cache volume**: only works for the docker adapters, and the install still unpacks every package.
- **Install dependencies in the image**: the build context is the environment directory (ADR-0006), which does not hold the lockfile.

## Consequences

- Only profile resolution knows about the profile keys; consent, setup and the checkout copy receive one combined `carry` and one `postCopy`, so the carry consent (ADR-0007) covers the profile's paths unchanged.
