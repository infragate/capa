# Grok Build CLI (`grok`)

> **Status:** Full integration  
> **Skills dir:** `.grok/skills/` (global: `$GROK_HOME/skills`, default `~/.grok/skills`)  
> **Docs root:** <https://docs.grok.com/build>

Source-of-truth definition: [`src/shared/providers/entries/grok.ts`](../../src/shared/providers/entries/grok.ts).

Grok Build has two surfaces that read different folders. This provider is the
Terminal UI (the `grok` CLI); run it through `capa wrap grok`. The desktop
Agents Window reads `.cursor/skills`, `.cursor/rules/*.mdc`, `.cursor/mcp.json`
and `.cursor/hooks.json`, so use the [`cursor`](./cursor.md) provider for it.
Enable both providers to cover both surfaces.

Run `grok inspect` to see every rule, skill, hook and MCP server Grok found,
and where each one came from.

## Capa integration

| Feature | Path | Notes |
| --- | --- | --- |
| Skills | `.grok/skills/<id>/` | The Terminal UI reads `.agents/skills` only at user level (`~/.agents/skills`), so project skills go to its own folder. |
| MCP | `.grok/config.toml` → `mcp_servers.capa.url` | **TOML**, same table as Codex. No per-sub-agent entries. Grok also merges `.mcp.json`, `~/.claude.json` and `.cursor/mcp.json` below this file. capa's tools show up as `capa__<tool>`. |
| Instructions | `AGENTS.md` | Read in every directory from the repo root down to the working directory. Gitignored files are skipped. |
| Rules | folded into `AGENTS.md` | `.grok/rules/*.md` has no path scoping, so directory `appliesTo` globs go to nested `AGENTS.md` files, as for Codex. Grok only loads a nested file when it is started inside that directory. |
| Sub-agents | — | `.grok/agents/` exists. The Agents Window reads it in Cursor's format; the Terminal UI's format is not documented. |
| Hooks | `.grok/hooks/capa.json` → `hooks` | Claude-style `{ "hooks": { <Event>: [{ matcher, hooks: [...] }] } }`, with `name = "capa:<hookId>"` on entries capa owns. Not meant to be committed: commands use per-machine paths. |
| Plugin manifests | — | The Terminal UI reads Claude Code plugins; it has no manifest of its own. |

## Trust

Grok only runs a project's hooks and starts its project MCP servers (including
capa's) after you trust the folder: run `/hooks-trust` in a session, or start
it with `grok --trust`. Headless runs (`grok -p`) need `--trust` too.

## Running next to other providers

The Terminal UI also reads other agents' files:

- **Cursor:** `.cursor/mcp.json`, and `.cursor/hooks.json` only when
  `[features] cursor_hook_entries` is on in `~/.grok/config.toml` (it is off by
  default). capa writes Grok's own hook file either way, so with that switch on
  and Cursor active, each capa hook fires twice in the Terminal UI.
- **Claude Code:** `CLAUDE.md`, `*.md` in `.claude/rules/` (with `paths:`
  stripped, so scoped rules apply everywhere), Claude skills, `.mcp.json`
  (including capa's per-sub-agent servers) and `.claude/settings.json` hooks.
  With `claude-code` and `grok` both active, Grok sees capa's content twice.
  Turn that off in `~/.grok/config.toml` with `[compat.claude]` (`skills`,
  `rules`, `mcps`, `hooks`, `agents` = `false`) or the matching
  `GROK_CLAUDE_*_ENABLED` variables. A project's `.grok/config.toml` can't
  set these.

## Hooks event mapping

Matchers use Claude's tool names (`Bash`, `Read`, `Edit`), which Grok maps to
its own. Canonical → Grok: `sessionStart → SessionStart`,
`sessionEnd → SessionEnd`, `userPromptSubmit → UserPromptSubmit`,
`beforeTool → PreToolUse`, `afterTool → PostToolUse`,
`afterToolFailure → PostToolUseFailure`,
`beforeShell → PreToolUse` + `matcher: Bash`,
`afterShell → PostToolUse` + `matcher: Bash`,
`afterFileEdit → PostToolUse` + `matcher: Edit|Write`,
`subagentStart → SubagentStart`, `subagentStop → SubagentStop`,
`preCompact → PreCompact`, `stop → Stop`. Grok doesn't document a matcher for
MCP tools, so `beforeMcpCall` / `afterMcpCall` have no mapping, and there is
no `beforeFileRead` event. Target other Grok events (`PermissionDenied`,
`StopFailure`, `Notification`, `PostCompact`) with `on: grok:<EventName>`.

Grok's default hook timeouts are short (`PreToolUse` 5 s, `SessionEnd` 1.5 s);
set `timeout` on hooks that need longer.
