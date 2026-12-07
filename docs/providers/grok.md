# Grok Build CLI (`grok`)

> **Status:** Full integration  
> **Skills dir:** `.grok/skills/` (global: `~/.grok/skills`)  
> **Docs root:** <https://docs.grok.com/build>

Source-of-truth definition: [`src/shared/providers/registry.ts → grok`](../../src/shared/providers/registry.ts).

Grok Build has two surfaces that read different folders. This provider is the
Terminal UI (the `grok` CLI); run it through `capa wrap grok`. The desktop
Agents Window reads `.cursor/skills`, `.cursor/rules/*.mdc`, `.cursor/mcp.json`
and `.cursor/hooks.json`, so use the [`cursor`](./cursor.md) provider for it.
No project-level skills folder is read by both surfaces; enable both providers
to cover both.

## Capa integration

| Feature | Path | Notes |
| --- | --- | --- |
| Skills | `.grok/skills/<id>/` | The Terminal UI reads `.agents/skills` only at user level (`~/.agents/skills`, the one folder both surfaces share), so project skills go to its own folder. |
| MCP | `.grok/config.toml` → `mcp_servers.capa.url` | **TOML**, same table as Codex. No per-sub-agent entries. Grok also merges `.mcp.json` and `.cursor/mcp.json` below this file. |
| Instructions | `AGENTS.md` | Read from the repo root down to the working directory. |
| Rules | folded into `AGENTS.md` | `.grok/rules/*.md` has no path scoping, so directory `appliesTo` globs go to nested `AGENTS.md` files, as for Codex. |
| Sub-agents | — | `.grok/agents/` exists, but its file format is not documented yet. |
| Hooks | `.grok/hooks/capa.json` → `hooks` | Claude-style `{ "hooks": { <Event>: [{ matcher, hooks: [...] }] } }`, with `name = "capa:<hookId>"` on entries capa owns. Not meant to be committed: commands use per-machine paths. |
| Plugin manifests | — | Grok's plugin manifest is not documented yet. |

## Hooks

Grok only runs project hooks after you trust them: run `/hooks-trust` in a
session, or start it with `grok --trust`.

Grok also runs `.cursor/hooks.json`. When Cursor is an active provider, capa
writes no Grok hook file, so each hook fires once.

Canonical → Grok: `sessionStart → SessionStart`, `sessionEnd → SessionEnd`,
`userPromptSubmit → UserPromptSubmit`, `beforeTool → PreToolUse`,
`afterTool → PostToolUse`, `afterToolFailure → PostToolUseFailure`,
`subagentStart → SubagentStart`, `subagentStop → SubagentStop`,
`preCompact → PreCompact`, `stop → Stop`. Grok's tool names are not
documented, so the shell, file and MCP events have no mapping yet. Target
Grok events directly with `on: grok:<EventName>`.
