# Claude Code (`claude-code`)

> **Status:** Full integration  
> **Skills dir:** `.claude/skills/` (global: `$CLAUDE_CONFIG_DIR/skills`)  
> **Docs root:** <https://code.claude.com/docs/en/memory>

Source-of-truth definition: [`src/shared/providers/registry.ts → claude-code`](../../src/shared/providers/registry.ts).

## Capa integration

| Feature | Path | Notes |
| --- | --- | --- |
| Skills | `.claude/skills/<id>/` | Standard SKILL.md tree. |
| MCP | `.mcp.json` → `mcpServers.capa.url` | JSON map; per-sub-agent entries (`mcpServers.capa-<agentId>`) supported. |
| Instructions | `AGENTS.md` | Universal marker blocks, shared with `codex`, `cursor` and other AGENTS.md readers. Claude Code reads `AGENTS.md` natively from v2.1.277. capa never writes `CLAUDE.md`: on install it strips its old blocks from one and deletes the file if nothing else is left. Claude Code reads only `CLAUDE.md` when both exist, so if yours has your own content, capa warns; add an `@AGENTS.md` line to it, or set Project instructions to `claude-md-and-agents-md` in `/config`. |
| Rules | `.claude/rules/<id>.md` | YAML frontmatter — capa's `appliesTo` maps to `paths`. A file with no `paths` is loaded unconditionally. |
| Sub-agents | `.claude/agents/<id>.md` | Markdown + frontmatter (`name`, `description`, `model: inherit`). Also folds a `sub-agent:<id>` snippet into `AGENTS.md`. |
| Hooks | `.claude/settings.local.json` → `hooks` | JSON map keyed by event (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop`, `SubagentStop`, `PreCompact`, `Notification`). Capa upserts `[{ matcher, hooks: [{ name: "capa:<id>", type, command, timeout }] }]` and only touches the entries it tagged. |
| Plugin manifests | `.claude-plugin/plugin.json` (`pluginProviderId: claude`) | Parsed by `parseClaudeManifest`. Hoisted to front of plugin search order — see [plugin docs](../README.md#plugin-discovery-and-unpack). |

## Hooks file

Capa writes hooks to `.claude/settings.local.json`, not the shared
`.claude/settings.json`. Hook commands are tied to one machine (materialised
scripts live under `~/.capa/hooks/<projectId>/`, and the agent activity hooks
carry a project id derived from the clone's path), so they don't belong in a
committed file. Claude Code merges hooks from both files, so hand-written hooks
in `settings.json` keep running next to capa's. Each developer runs
`capa install` to get capa's hooks.

On the first install after upgrading, capa moves the entries it tagged
(`name: "capa:<id>"`) out of `settings.json` into the local file. Your own
hooks, `permissions` and every other key stay where they are. When
`capa clean` leaves the local file empty, capa deletes it.

Keep `.claude/settings.local.json` out of git. Claude Code ignores it on its
own only once Claude Code itself has written the file, and capa usually creates
it first. Add it to your `.gitignore` (or `.git/info/exclude`):

```gitignore
.claude/settings.local.json
```

## Hooks event mapping

Capa translates canonical events to Claude's hook event names:
`beforeTool → PreToolUse`, `afterTool → PostToolUse`,
`userPromptSubmit → UserPromptSubmit`, `sessionStart → SessionStart`,
`sessionEnd → SessionEnd`, `stop → Stop`, `subagentStop → SubagentStop`,
`preCompact → PreCompact`. `beforeShell` / `afterShell` re-use
`PreToolUse` / `PostToolUse` with an automatic `matcher: Bash` so the
hook only fires for shell tool invocations. `afterFileEdit` uses
`matcher: Edit|MultiEdit|Write`, and `beforeMcpCall` / `afterMcpCall` use
`matcher: mcp__.*`. Claude treats a bare word matcher as an exact tool
name, so the MCP family needs the regex form.

For agent activity, Claude loads skills through its `Skill` tool, so capa
records those calls as skill spans. Events fired inside a sub-agent carry
`agent_id` / `agent_type`, which capa stores so the Activity view can mark
which spans a sub-agent ran.

## Sources

- Memory & rules organisation: <https://code.claude.com/docs/en/memory>
- `.claude/rules/`: <https://code.claude.com/docs/en/memory#organize-rules-with-claude/rules/>
- Hooks reference: <https://docs.claude.com/en/docs/claude-code/hooks>
- Settings files and precedence (`.claude/settings.local.json`): <https://code.claude.com/docs/en/settings>

Last verified: 2026-05-24
