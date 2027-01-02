# Lean Sandbox environment for this repository: Node + the Contract tools + python3 (the lambda-microvm runner tests) + rtk/gh/rg/fd.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep fd-find python3 procps \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd
# gh: Debian's is too old for GitHub's current API (`gh pr edit` and `gh issue view` fail).
RUN v=2.106.0 a="$(dpkg --print-architecture)" \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v$v/gh_${v}_linux_$a.tar.gz" \
  | tar -xz --no-same-owner -C /usr/local --strip-components=1 "gh_${v}_linux_$a/bin/gh"
# rtk: pi-rtk-optimizer rewrites bash commands to `rtk ...`, so the binary must be here.
RUN case "$(uname -m)" in \
      x86_64) t=x86_64-unknown-linux-musl ;; \
      aarch64) t=aarch64-unknown-linux-gnu ;; \
      *) echo "rtk: unsupported arch $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v0.51.0/rtk-$t.tar.gz" | tar -xz -C /usr/local/bin rtk
