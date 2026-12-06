# A copied code index stays valid and is synced after the copy

The `carry` setting exists so a gitignored local code index can enter the Sandbox instead of being rebuilt. Spike #2 checked this with CodeGraph 1.6.3, whose index lives in `.codegraph/` (SQLite). The index stores paths relative to the project root and a content hash per file, so it does not depend on the absolute path or on mtimes. Copying a repository with `git clone` (fresh mtimes, another path) plus a tar of `.codegraph/` left the index "up to date"; editing one file then made `codegraph sync` re-parse only that file. On a 991-file repository, syncing one changed file took 2.8 s against 22 s for a full `codegraph index`; a host index that was already stale carried its pending changes over and the first sync re-parsed only those (78 files). We therefore keep the design: carry the index directory and run `codegraph sync` as the post-copy command, whose failure is only a warning.

## Consequences

- Carry the whole `.codegraph/` directory (`codegraph.db` with its `-wal`/`-shm` files); a host daemon may hold recent writes in the WAL.
- A database copied while a host daemon is writing may be inconsistent. The post-copy `sync` then fails as a warning and the agent can rebuild with `codegraph index`.
- Not verified: a different CodeGraph version inside the Sandbox. The index records `indexed_with_version` and an extraction version, so a mismatch may force a full rebuild instead of an incremental sync.
