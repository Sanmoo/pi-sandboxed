# pi-sandboxed

A [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) extension that runs a session's tools, subagents included, inside a Sandbox. See `GLOSSARY.md` for the vocabulary and `docs/adr/` for the decisions.

Status: early. The extension is inert unless `PI_SBX=1`; with it, `bash` runs through the Sandbox adapter selected by `PI_SBX_ADAPTER` (default `docker`, not implemented yet, so every command fails closed).

## Development

Requires Node ≥ 22.18 (runs TypeScript directly).

```sh
npm install
npm test           # fast tier: offline Seam 1 sessions over a temp-dir double adapter
npm run test:slow  # slow tier: real adapters (Docker)
npm run typecheck
```
