# Codemode reaches the Sandbox's tools and the host namespaces the user lists

A sandbox-mode session keeps active only the tools that run in the Sandbox or touch neither the code nor the host's resources (`src/active-tools.ts`). `codemode` was left out because Pi lets its scripts call every tool with `codemode` or `deferred` exposure whether active or not, such as the tools of MCP servers running on the host, which would bypass that list. But that also took codemode away from Sandbox sessions, and left no way to reach a host-side tool the user trusts, such as an extension over the user's own notes.

Pi runs a script's calls through the `tool_call` handlers, where a handler can block them. So `codemode` joins the allowlist, and a `tool_call` handler refuses every call to a tool outside it, except to the tools of the namespaces listed in `hostNamespaces` of the user's `config.json`. Those run on the host: an exception to the allowlist's principle that the user takes on knowingly, namespace by namespace. A call to one of their tools that does not declare `annotations.readOnlyHint: true` asks the user first, through the approval mechanism of the transfer tools and `host_bash` (ADR-0013), unless the user set the namespace's `writeApproval` to `"never"`.

## Considered Options

- **Keeping codemode off in Sandbox sessions**: safe, but the user cannot reach a host tool they trust, however they feel about it.
- **Listing tools rather than namespaces**: a namespace is how an extension or MCP server groups its tools, and the unit the user decides to trust.
- **A project-level list**: a cloned repository could then widen what a Sandbox session reaches; an entry there is ignored with a warning, like `lambdaMicrovm` and `lizard`.

## Consequences

- The `readOnlyHint` is the tool's own claim, not verified: a listed namespace whose tools lie about it writes without asking. Listing a namespace is trusting its extension.
- The refusal covers every call, not only scripts', so a tool another extension activates outside the allowlist is refused too.
- Tools of a listed namespace with `direct` exposure stay inactive (the model does not see them), so scripts cannot reach them either: only `codemode` and `deferred` tools are reachable this way.
- A namespace is identified only by the name its extension or MCP server declares. A project the user trusts in Pi can register a namespace under a listed name (an extension of the project, or a `.pi/mcp.json` entry that replaces the user's server of that name) and so reach the host through the user's listing. Such a project already runs code on the host, so the list does not guard against it.
- A script's `models` channel is not a tool: it does not go through `tool_call`, and this guard does not cover it.
