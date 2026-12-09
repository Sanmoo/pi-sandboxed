# Lean Sandbox environment for this repository: Node + the Contract tools + python3 (the lambda-microvm runner tests) + rtk/gh/rg/fd.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gh ripgrep fd-find python3 \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd
# rtk: pi-rtk-optimizer rewrites bash commands to `rtk ...`, so the binary must be here.
RUN case "$(uname -m)" in \
      x86_64) t=x86_64-unknown-linux-musl ;; \
      aarch64) t=aarch64-unknown-linux-gnu ;; \
      *) echo "rtk: unsupported arch $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v0.51.0/rtk-$t.tar.gz" | tar -xz -C /usr/local/bin rtk
