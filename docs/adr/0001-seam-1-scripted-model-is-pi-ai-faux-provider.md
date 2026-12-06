# Seam 1 drives a real Pi session with pi-ai's faux provider

The Seam 1 harness needs a model that emits predetermined tool calls without any request to a real provider. Spike #2 confirmed that `@earendil-works/pi-ai` (1.8.0) ships one: `fauxProvider()` returns a `Provider` plus a response queue (`setResponses`, `appendResponses`), and `ModelRuntime.registerNativeProvider(faux.provider)` makes it selectable in a session built with `createAgentSession()`. A response step is either a fixed `fauxAssistantMessage(fauxToolCall(...), { stopReason: "toolUse" })` or a function of the request context, so a scenario can assert on the tool result it just received. We use it for Seam 1; plan B (calling tools directly on the session) is not needed.

Verified with `@earendil-works/pi-coding-agent@1.8.0` on Node 26, with `globalThis.fetch` replaced by a function that throws: an inline extension's `bash` override ran, the scripted second response saw its result, and no network call was attempted.

## Consequences

- Test-only dependencies: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai`, pinned to the same exact version, since the faux provider is not a stable public contract across Pi releases.
- `ModelRuntime.create({ authPath: <tmp>, modelsPath: null, refreshOnCreate: false })` keeps the runtime off the user's credentials and the catalog network; `PI_CODING_AGENT_DIR` must point at a temporary agent dir because subagent children read it through `getAgentDir()`.
- Pi spreads the UI context it receives (`{ ...uiContext }`), so a test UI double must be a plain object with its methods as own properties; a `Proxy` loses them.
- A subagent child gets its own `ModelRuntime` but pi-subagents replays the parent's registered native providers onto it, so parent and children consume the same faux response queue in call order.
- Extensions passed only as inline `extensionFactories` do not reach subagent children. Scenarios with children load the extension under test from the temporary agent dir's `settings.json` (`extensions: [...]`), the way the user installs it.
