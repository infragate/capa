# Capabilities File Schema

Full reference for the capabilities file structure (`capabilities.toml`, `capabilities.yaml` or `capabilities.json`, at the project root or under `.config/` or `.config/capa/`; when several exist capa takes TOML, then YAML, then JSON): basic layout, skills (all eight types), servers, tools, rules (including `type: local`), plugins (full unpack), security, `agentActivity`, `requiresCommands`, the `agents` section, and sub-agents.

A machine-readable JSON Schema lives at `https://raw.githubusercontent.com/infragate/capa/main/schema/capabilities.schema.json`. `capa init` references it (a `# yaml-language-server: $schema=…` first line in YAML, a `#:schema …` first line in TOML, a `$schema` key in JSON) so editors autocomplete and validate the file. Every field in the schema has a description, so editor hovers explain each option.

## Basic Structure (YAML)

```yaml
# providers is optional — when omitted, resolved at install time via
# --provider flag, DB memory from a previous install, or interactive prompt.
providers:
  - cursor
  - claude-code

options:
  toolExposure: search  # 'expose-all' | 'on-demand' | 'search' | 'none' (see notes below)
  # agentActivity: true     # default on — inject system hooks for the Activity feed; set false to opt out
  # security: { blockedPhrases, allowedCharacters }
  # requiresCommands: [ { cli, description? } ]

# agents: { base?, additional? }

skills:
  - id: skill-id
    type: inline|remote|github|gitlab|git|local|installed|plugin
    def: { ... }

servers:
  - id: server-id
    type: mcp
    expose: all | except | exactly | none   # optional, default all
    tools: [remote_name]              # only with except / exactly
    def: { ... }

tools:
  - id: tool-id
    type: mcp|command
    def: { ... }

# rules: [ { id, type, content?, url?, path?, def?, providers?, appliesTo?, alwaysApply?, description?, visibility?, scope? } ]

# plugins: [ { id?, type: github|gitlab|git, def: { repo (github/gitlab) | url (git), subpath?, version?, ref?, description? }, servers?: { <manifestKey>: { as?: <serverId>, expose?: all|except|exactly|none, tools?: [<remoteName>] } } } ]
# Plugins unpack into skills + servers + rules + sub-agents + hooks (Claude/Cursor manifests).
# `def.repo` mirrors the skill grammar:
#   - `owner/repo`                    — manifest at the repo root
#   - `owner/repo@plugin-name`        — recursive search by basename / manifest name
#   - `owner/repo::path/inside/repo`  — exact subpath

# subagents: [ { id, providers?, description?, skills, tools, instructions? } ]
```

## Skills Section (eight types)

- **inline**: Embed SKILL.md content in `def.content`. Use `requires: ['@server_id.tool_id']` for MCP tools, plain ID for command tools.
- **github**: `def.repo: owner/repo@skill-name` (search) or `owner/repo::path/to/skill-name` (exact). See "Repo string format" below for details.
- **gitlab**: `def.repo: group/subgroup/repo@skill-name` (search) or `group/subgroup/repo::path/to/skill-name` (exact). Subgroups are supported.
- **git**: `def.url` is the clone URL of any git host (ends in `.git`; `https`, `http`, `ssh` or `file`); `def.path` is the skill directory inside the repo (default: the root). Pin with `def.version` (tag/branch) or `def.ref` (commit). Unpinned installs take the newest `vX.Y.Z` tag. Private repos use your git credential helper.
- **remote**: `def.url` to a SKILL.md URL.
- **local**: `def.path` to a directory containing SKILL.md (read on each install).
- **installed**: User installed the skill elsewhere; capa only records it for tool binding. Declare directly in capabilities.yaml (no CLI shortcut) — set `def.description` and `def.requires` as needed.
- **plugin**: Binds tools to a skill shipped by a configured plugin (the plugin installs the SKILL.md). Capa does not fetch or install anything from this entry; it warns at install time if the id does not match any plugin manifest skill.

## Repo string format (`@` vs `::`)

The `def.repo` field used by skills, rules, and agent snippets has two grammars with different resolution semantics:

| Form | Right-hand side | Resolution |
|---|---|---|
| `owner/repo@<name>` | A **basename** (no slashes) | Capa searches the cloned repo recursively for an entry matching `<name>` — a directory containing `SKILL.md` for skills, or a file whose basename equals `<name>` for rules / snippets. |
| `owner/repo::<path>` | An **exact path** from the repo root | No search. The path must point at the right thing exactly: a directory containing `SKILL.md` for skills, or the markdown file for rules / snippets. |

Both forms accept an optional pinning suffix:
- `:version` — tag or branch name (`…@skill:v1.2.0`, `…::rules/git.md:main`)
- `#sha` — full or short commit SHA (`…@skill#abc1234`)

**When to use which:**
- Use `@` when the name is unique inside the repo — most repos have only one `git-conventions/` skill, one `AGENTS.md`, etc.
- Use `::` when (a) the name collides, (b) the repo layout is part of the contract, or (c) you want the reference to fail loudly if the file ever moves.
- Raw URLs translated by capa (e.g. `https://gitlab.com/.../-/raw/main/AGENTS.md`) always resolve as `::` exact paths internally.

## Servers Section

- **Local (subprocess)**: `def.cmd`, `def.args`, optional `def.env`.
- **Remote (HTTP)**: `def.url`, optional `def.headers`. Use `tlsSkipVerify: true` for self-signed certs. OAuth2 probe is skipped when `Authorization` header is set.

### Secret values (`env` / `headers`)

Each map value may be:

| Form | Example | When resolved |
|------|---------|----------------|
| Literal / capa variable | `"${BraveApiKey}"` or `"plain"` | `${VarName}` from encrypted project variables at connect time |
| `fromEnv` | `{ fromEnv: "BRAVE_API_KEY" }` | OS env var at connect / passthrough write time |
| `fromCommand` | `{ fromCommand: "op read \"op://Vault/Item/credential\"" }` | Command stdout (trimmed), on demand |
| `fromFile` | `{ fromFile: "./secrets/token" }` | File contents (UTF-8, trailing newline stripped). A relative path must stay inside the project (links included); use an absolute path for a file outside it |

External sources are **not** stored in capa’s DB — they are fetched when an MCP client connects (or when `--passthrough` materializes native configs). A remote server that uses one needs approval in `capa install`, which shows the source and the URL it is sent to; changing either asks again. The same goes for a `${VarName}` in a remote server's `url` or `headers`. Prefer them when the org already mandates 1Password, Vault, aws-vault, etc.

```yaml
servers:
  - id: brave-search-server
    type: mcp
    def:
      cmd: npx
      args: [-y, "@modelcontextprotocol/server-brave-search"]
      env:
        # Stored in capa (encrypted at rest):
        BRAVE_API_KEY: ${BraveApiKey}
        # Or on-demand from the OS / a secret manager:
        # BRAVE_API_KEY:
        #   fromEnv: BRAVE_API_KEY
        # OTHER:
        #   fromCommand: op read "op://Vault/Item/credential"
  - id: remote-mcp
    type: mcp
    def:
      url: https://mcp.example.com
      headers:
        Authorization:
          fromEnv: MCP_BEARER_TOKEN
```

CLI equivalents: `--env-var`, `--env-from-env`, `--env-from-command`, `--env-from-file` (and matching `--header-from-*`).

Optional top-level `description` is shown in `capa sh`.

### Server tool exposure (`servers[].expose`)

Which of a server's live remote tools become capa tools, without writing one
`tools:` entry per tool. Orthogonal to `options.toolExposure`, which controls how
capa presents tools it already has to the MCP client.

**Declaring tools yourself turns the policy off.** Once any `tools:` entry
points at a server, those entries are the complete tool list for it — exactly
how capa behaved before `expose` existed, so no existing file changes meaning.
`expose` only decides what happens for servers you have *not* curated by hand,
and install warns if a written `expose` is being ignored for this reason.

| `expose` | Tools that exist (server has no `tools:` entries) | `tools` list |
|---|---|---|
| omitted (**default**) | Same as `all` | must be absent |
| `all` | Every tool from the server's live `tools/list` | must be absent |
| `except` | Every remote tool minus the denylist | required — remote names |
| `exactly` | Only the named remote tools | required — remote names |
| `none` | Nothing — the server contributes no tools at all | must be absent |

```yaml
servers:
  - id: github          # no tools: entries point at @github, so the policy runs
    type: mcp
    expose: except
    tools: [delete_repo, force_push]   # remote names, not capa ids
    def:
      url: https://example.com/mcp

  - id: brave           # curated by hand below: expose would be ignored here
    type: mcp
    def:
      cmd: npx
      args: [-y, "@modelcontextprotocol/server-brave-search"]

tools:
  - id: search
    type: mcp
    def:
      server: "@brave"
      tool: brave_web_search
      defaults: { count: 5 }
```

- Tools a policy exposes are callable without a skill `requires:` entry. Under
  `toolExposure: on-demand`, activate the whole server with
  `setup_tools(['@github'])`. Tools you declare under `tools:` keep the old
  behavior — a skill has to require them.
- Use `expose: none` when a server should contribute nothing on its own and you
  have not declared entries for it either.
- Synthesized tools are resolved from the live server at install/configure time
  and are never written back to the capabilities file. Names in
  `except`/`exactly` that the server does not advertise are install warnings.
- `capa add --server` writes no `expose` (so: `all`); pass
  `--expose except --tools a,b`, `--expose exactly --tools a,b`, or
  `--expose none`. `capa add --tool` prints a note when it turns a server's
  policy off.
- Plugin servers take the same policy and the same rule:
  `plugins[].servers.<key>.expose` (with `tools`), alongside `as`.
- `--passthrough` writes the whole native server, so `except` / `exactly` are
  not applied there — the provider gets every tool the server offers.
- A 50-tool server under `toolExposure: expose-all` puts a lot of schema in
  context, and exposes everything an untrusted server offers; pair it with
  `on-demand`, or narrow it with `exactly` / `except` / `none` / explicit
  `tools:` entries.

## Tool Exposure (`options.toolExposure`)

Controls how capa exposes skill tools to the MCP client. Four modes:

| Mode | `tools/list` returns | Per-install MCP file writes | Agent invocation path |
|------|----------------------|------------------------------|------------------------|
| `'expose-all'` | Every tool required by any active skill, with full input schemas | Yes — main `capa` entry + sub-agent `capa-<id>` entries | Direct MCP `tools/call` |
| `'on-demand'` | Only the meta-tools `setup_tools` and `call_tool` | Yes — same as expose-all | Agent calls `setup_tools(['<skill>'])` (returns compact `name(required, optional?)` signature list), then `call_tool(name, data)`. If the call is invalid the full schema is returned in the error so the agent can self-correct without re-running setup. |
| `'search'` (what `capa init` writes) | Only the meta-tools `search` and `call_tool` | Yes — same as expose-all | Agent calls `search('<what it needs to do>')`, gets back the best-matching tools as compact signatures with descriptions, then `call_tool(name, data)`. Same error-returns-the-schema behavior. |
| `'none'` | Empty list | **No** — capa skips all project-local MCP config files (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml` `mcp_servers.capa`, sub-agent `capa-<id>` entries). Any previously-written entries are removed on install. | The agent must use `capa sh <group> <tool> [--args]` (see [`commands.md`](./commands.md)). Sub-agent instruction files are still installed for documentation but their tools are not reachable over MCP. |

Notes on `'search'`:
- Discovery is by task, not by skill id: `search('open a pull request')` returns the tools whose names and descriptions match those words. Plain term matching — no embeddings, no index — scored over every tool in the project, which is fast at the scale a capabilities file reaches.
- Matches are **activated** for the session, exactly like `setup_tools` does, so a tool goes straight from a search result into `call_tool`. Searches accumulate: tools found earlier stay callable.
- `search` takes an optional `limit` (default 10, max 50). An empty query lists tools alphabetically, which is the "what is there?" case.
- `setup_tools` is not available in this mode — calling it returns a pointer to `search`.
- Pairs well with a server-wide `expose: all` (see [Server tool exposure](#server-tool-exposure-serversexpose)): the whole server is reachable, and the agent pulls in only the handful of tools each task needs.
- Searches match a tool's id, remote name, server/group, and description. Tools capa synthesized from a server's `expose` policy carry the server's own descriptions; a tool you declare by hand in `tools:` only has the `description` you write there, so write one — the id alone is thin search text.

Notes on `'none'`:
- The capa HTTP server still runs and the project endpoints stay live; `tools/list` returns empty so MCP-aware agents don't try to discover tools through capa's MCP endpoint. `tools/call` is **not** gated — that's the path `capa sh` uses to execute tools, and gating it would mean rejecting `capa sh` itself.
- Useful when the user prefers to keep `.mcp.json` clean or has policy restrictions against writing per-project MCP configs.
- Switching to `'none'` on a project that previously installed under another mode cleans up the old entries on the next `capa install`.

## Agent Activity (`options.agentActivity`)

When enabled (default — omit the field or set `true`), capa injects **system hooks** (`capa-sys-activity-*`) at install time. Those hooks POST lifecycle and tool events into the project's Activity feed in the Web UI. The MCP proxy also records tool calls (with secret redaction).

- Set `agentActivity: false` to opt out; the next `capa install` removes the system hooks.
- System hooks are managed and **hidden** from the Hooks editor — do not declare them in `hooks:`.
- Activity only installs events the target provider actually maps (avoids skip warnings on wrap).

```yaml
options:
  toolExposure: on-demand
  agentActivity: true   # default; set false to disable the Activity feed
```

## Security Options (`options.security`)

- **blockedPhrases**: List of strings, or `{ file: "./path.txt" }`. Blocks install if any skill file contains a phrase. Omit to disable.
- **allowedCharacters**: Extra regex character class beyond baseline (printable ASCII + tab/LF/CR). `""` = baseline only; `"[\\u00A0-\\uFFFF]"` = allow all Unicode. Omit to disable sanitization.

Only present properties are applied. Same checks apply to agent snippet content.

## Rule Conflicts (`options.rules.conflicts`)

`warn` or `error`. Controls how rule placement conflicts (a provider-restricted rule visible to an excluded provider through a shared instructions file, or an `appliesTo` scope that can't be represented natively) are handled. See [Rules Section](#rules-section).

## CLI Prerequisites (`options.requiresCommands`)

List of `{ cli: "executable", description?: "hint" }`. A command missing from `PATH` (`which`/`where`) is an install warning, or aborts the install with `onInstallError: stop`.

## Tools Section

- **MCP tool**: `def.server: "@server-id"`, `def.tool: tool_name`. Optional `def.defaults` for pre-filled args. Reference in skills as `@server_id.tool_id`.
- **MCP formatter** (optional): `def.formatter.cmd` pipes the serialized tool output through a shell command on the CAPA server before returning it to MCP clients and `capa sh`. Use for human-oriented output (e.g. `jq` to turn JSON rows into TSV). On failure or timeout (default 3000ms, override with `def.formatter.timeout`) the original output is returned unchanged. Command-type tools do not use `formatter` — pipe inside `def.run.cmd` instead. Use `capa sh --raw <tool>` to skip formatting and get the raw tool output. **Security:** the formatter runs as an operator shell command at the gateway and receives tool output (which may be attacker-influenced) on stdin as data — do not use formatters that re-execute stdin content (e.g. `eval`, `xargs sh -c`).
- **Command tool**: `def.run.cmd` with `{arg}` placeholders, `def.run.args` (name, type, description, required, optional `default`). Optional `def.init.cmd` for one-time setup. Optional `group` for nesting in `capa sh`.

Optional top-level `description` for MCP schema and `capa sh`.

## Agents Section

Manages `AGENTS.md` and (when `claude-code` in providers) `CLAUDE.md`.

- **base**: Optional. `ref: url` or `type: github|gitlab|local` with `def.repo` or `path`. Content written without markers; re-downloaded on each install.
- **additional**: List of snippets. Each wrapped in `<!-- capa:start:id -->` … `<!-- capa:end:id -->`. Types: `inline` (id, content), `remote` (id, url), `github`/`gitlab` (def.repo; id optional). For `github`/`gitlab` snippets the `def.repo` field follows the [repo string format](#repo-string-format--vs-) above — usually `owner/repo::path/to/file.md` since you almost always know the file's exact location.

`capa install` upserts and prunes by id. `capa clean` removes all capa-owned blocks; empty files are deleted.

## Sub-Agents Section (`subagents`)

Defines named sub-agent configurations. On `capa install`, each sub-agent produces:

| Provider | MCP registration | Agent definition file | Notes |
|---|---|---|---|
| `claude-code` | `.mcp.json` → `capa-{id}` (filtered endpoint) | `.claude/agents/{id}.md` + `CLAUDE.md` block | Claude Code reads `.claude/agents/` for sub-agent definitions |
| `cursor` | (none — main `capa` entry only) | `.cursor/agents/{id}.md` | Cursor reads `description` field to auto-delegate |

The **filtered MCP endpoint** at `/{projectId}/agents/{id}/mcp` exposes only the tools declared in `tools`. Calls to other tools are rejected with a clear error.

```yaml
subagents:
  - id: infra-agent
    description: AWS CDK and Terraform specialist. Use when working in backend-infra/ or user-infra/.
    providers: [claude-code, cursor]
    skills:
      - my-iac-skill          # skill IDs from the top-level skills array
    tools:
      - search_cdk_docs       # bare local id
      - aws-iac.validate_cfn  # server.tool form also accepted
      - '@aws-iac.tag_resources'  # @server.tool form (same dialect as skills.requires)
    instructions: |
      You are the infra-agent. Work exclusively in backend-infra/ and user-infra/.

  - id: api-agent
    description: Python Lambda and FastAPI specialist. Use for Lambda function work.
    skills:
      - my-serverless-skill
    tools:
      - get_lambda_guidance
      - sam_logs
    instructions: |
      You are the api-agent. Work on Lambda functions only.
```

**Fields:**
- `id` (required): Unique identifier. Used as the MCP key (`capa-{id}`) and agent file name.
- `providers` (optional): Provider allow-list for this subagent. Omit it or use `[]` to generate an adapter for every active top-level provider. Unknown provider IDs fail validation; known providers that are not active are ignored; active providers without a subagent integration produce a warning. Retargeting and clean remove only adapters and MCP entries that retain Capa's generated ownership signature, preserving same-name files or entries that were replaced manually.
- `description` (optional): Role description. For Cursor this drives automatic delegation — be specific.
- `skills` (required): List of skill IDs from the top-level `skills` array.
- `tools` (required): List of tools the subagent may call. Each entry references a tool in the top-level `tools` array using any of three equivalent forms — `tool_id` (bare local id), `server.tool` (qualified), or `@server.tool` (same dialect `skills.requires` uses). All three resolve to the same tool; pick whichever reads best. Only the resolved tools are exposed on the filtered MCP endpoint.
- `instructions` (optional): Markdown text appended to the agent file body.

**Validation:** `capa install` warns once per subagent reference (skill or tool) that doesn't resolve to a top-level entry — typos surface immediately instead of producing a junk-rendered bullet plus a silently-missing tool at runtime.

**Cleanup:** On each `capa install`, sub-agents removed from the config are automatically unregistered and their agent files removed. `capa clean` removes all sub-agent registrations.

## Rules Section

Defines rules installed into each provider's rules directory or instructions file.

- **Providers with a rules directory** (e.g. Cursor → `.cursor/rules/`): each rule is written as a separate file with optional YAML frontmatter (`description`, `globs`, `alwaysApply`).
- **Providers without a rules directory** (e.g. Codex, Gemini CLI): rule content is folded into the provider's instructions file as a capa marker block.

**Shared instruction files.** Several providers read `AGENTS.md` (Codex, Cursor, OpenCode, Gemini CLI, …). Which file each provider reads depends only on the `providers` list:
- Gemini CLI reads `AGENTS.md` when it is the only `AGENTS.md` reader. Otherwise capa gives it its own generated `GEMINI.md` (agent snippets plus the rules Gemini may see). Capa makes sure `.gemini/settings.json` → `context.fileName` includes that file (keeping Gemini's `GEMINI.md` default), records what it added in `capabilities.lock`, and `capa clean` removes only those entries.
- A rule restricted with `providers` that would still be visible to another reader of the same file (e.g. a Codex-only rule while Cursor also reads `AGENTS.md`) is a **visibility conflict**.
- A provider with a rules directory that also reads the file a rule is folded into (e.g. Cursor reading the `AGENTS.md` capa writes for Codex) gets the folded copy only; its native rule file is skipped so the rule isn't delivered twice. If the fold is a root `> Applies to:` fallback, capa warns (`scope-widened`) even under `scope: best-effort`, since that provider loses its native `appliesTo` scope. Use directory globs to keep the scope for every provider.

**`appliesTo` for folded rules.** Directory globs (`src/**`, `packages/api/**/*`) become marker blocks in nested files (`src/AGENTS.md`, `src/GEMINI.md`) for providers that read nested instruction files (Codex, Gemini CLI). The directory must already exist. Other globs (`**/*.py`) can't be scoped natively, so they are folded at the project root with an `> Applies to:` note; this is a **scope conflict**.

Conflicts are reported by `capa install` according to `options.rules.conflicts`: `warn` installs the rule and prints a warning; `error` skips the rule and records an install failure (aborting under `onInstallError: stop`). The default is `warn`, or `error` when `onInstallError: stop`; it will become `error` in the next major release. To accept a conflict for one rule, set `visibility: best-effort` or `scope: best-effort` on it.

**Fields:**
- `id` (required): Unique identifier, used as filename stem and capa marker id.
- `type` (required): `inline`, `remote`, `github`, `gitlab`, or `local`.
- `providers` (optional): Restrict this rule to specific providers. When omitted, applies to all.
- `appliesTo` (optional): Glob patterns for auto-attached rules (maps to Cursor `globs`, Claude `paths`, Copilot `applyTo`; nested instruction files for folded providers, see above).
- `visibility` (optional): `strict` (default) or `best-effort` — accept that other readers of a shared instructions file see this rule.
- `scope` (optional): `strict` (default) or `best-effort` — accept a root-level fold with an "Applies to" note when `appliesTo` can't be represented natively.
- `alwaysApply` (optional): When `true`, the rule is always loaded regardless of file context.
- `description` (optional): Human-readable description used in frontmatter.
- `content` (inline only): Literal rule content.
- `url` (remote only): Raw URL to fetch (for private repos prefer `type: github`/`gitlab` so capa uses your OAuth token instead of hitting the raw URL).
- `path` (local only): Path to a local markdown file, relative to the capabilities file. Re-read on each install.
- `def.repo` (github/gitlab only): Repository reference using the [repo string format](#repo-string-format--vs-). Use `::` for an exact file path (the common case for rules) or `@<basename>` to let capa search recursively.

```yaml
rules:
  - id: code-style
    type: inline
    alwaysApply: true
    description: Project code style guidelines
    content: |
      Use TypeScript strict mode. Prefer const over let.
      Always use explicit return types on exported functions.

  - id: local-conventions
    type: local
    path: ./rules/conventions.md
    alwaysApply: true

  - id: test-patterns
    type: inline
    appliesTo:
      - "**/*.test.ts"
      - "**/*.spec.ts"
    description: Testing conventions
    content: |
      Use describe/it blocks. Prefer toBe over toEqual for primitives.

  - id: typescript-standards
    type: github
    def:
      # Exact path (recommended for rules — file location is part of the contract)
      repo: my-org/standards::rules/typescript.md
    providers:
      - cursor

  - id: git-conventions
    type: gitlab
    alwaysApply: true
    def:
      # Subgroup repo + exact path, pinned to a tag
      repo: acme/platform/data/pipeline::rules/git-conventions.md:v1.2.0

  - id: shared-style
    type: github
    def:
      # Recursive search — works when "style.md" is unique in the repo
      repo: my-org/standards@style.md
```

`capa clean` removes all capa-installed rules. Rules can be scoped per-provider and support the same source types as skills (including `type: local`).

## Hooks Section

Lifecycle hooks installed into each provider's hook configuration. The schema is provider-agnostic — capa translates each hook to the provider-specific event name and entry shape using its provider registry.

**Fields:**
- `id` (required): Stable identifier. Used as a name tag (`capa:<id>`) so capa can surgically update or remove its own entries without disturbing user-authored ones.
- `description` (optional): Human-readable summary; surfaced in the local web UI.
- `on` (required): Either a canonical event name or a `<provider>:<event>` override.
  - **Canonical events**: `sessionStart`, `sessionEnd`, `userPromptSubmit`, `beforeTool`, `afterTool`, `afterToolFailure`, `beforeShell`, `afterShell`, `beforeFileRead`, `afterFileEdit`, `beforeMcpCall`, `afterMcpCall`, `subagentStart`, `subagentStop`, `preCompact`, `stop`.
  - **Provider-scoped events** (e.g. `cursor:beforeShellExecution`) target a single provider verbatim and are skipped for everyone else.
- `type` (optional): `command` (default — shell command) or `prompt` (text injected into the model when supported).
- `command` / `prompt` (one of, when no `source`): Inline body for command/prompt-type hooks.
- `matcher` (optional): Provider-specific tool/glob filter (e.g. Claude `Bash`, Cursor `Write|Edit` on `postToolUse`).
- `timeout` (optional): Per-hook timeout in seconds; provider may clamp.
- `failClosed` (optional): When true, hook failure aborts the action (Cursor only today).
- `sequential` (optional): Run hooks one-at-a-time instead of in parallel.
- `providers` (optional): Restrict installation to these provider ids; defaults to all active providers.
- `source` (optional): Pull the body from elsewhere instead of inlining `command` / `prompt`. Mirrors the Skill / Rule source grammar:
  - `{ type: inline, content }`
  - `{ type: remote, url }`
  - `{ type: github, def: { repo: 'owner/repo::scripts/before.sh' } }` (or `@basename` form)
  - `{ type: gitlab, def: { repo: 'group/repo::scripts/before.sh' } }`
  - `{ type: local, path: ./scripts/before.sh }` — relative to the capabilities file

When `source` is `inline` / `remote` / `github` / `gitlab`, capa fetches the body and materialises it under `~/.capa/hooks/<projectId>/<hook-id>` (NOT inside the project), chmod +x, and the provider entry's `command` references that absolute path.

`source.type: local` is special: the script already exists in the project and is version-controlled, so capa references the user's file in place via its absolute path — no copy is made under `~/.capa`, `chmod` is the user's responsibility, and edits to the script take effect immediately without re-running `capa install`. `capa clean` will never delete a local-source script.

> **Important — capa template variables vs shell variables.** capa
> resolves `${VarName}` placeholders (curly-braced) anywhere in the
> capabilities file at install time, prompting for any value the project
> doesn't already have stored. That syntax has nothing to do with the
> environment your hook script runs under — providers do **not** export
> the tool input as an env var; instead each fired hook receives a JSON
> payload on **stdin** (shape varies per provider). For non-trivial
> hooks that need to inspect the tool input, use `source: { type: local
> }` and have the script read stdin (e.g. `jq -r '.tool_input.command'`
> for Claude / Gemini / Codex, or `jq -r '.command'` for Cursor). Don't
> embed `${...}` in inline commands unless you actually want capa to
> substitute a project variable at install time.

```yaml
hooks:
  # Canonical event with an inline command — installed for every active
  # provider that maps `beforeShell`. The command is a shell one-liner
  # that runs at the moment the agent fires the hook; capa does NOT
  # interpolate anything inside single quotes here.
  - id: audit-shell
    description: Timestamp every shell invocation
    on: beforeShell
    command: 'date >> ~/.capa/audit.log'
    timeout: 5

  # Provider-scoped event — only Cursor receives this entry.
  - id: block-rm-rf
    on: cursor:beforeShellExecution
    matcher: 'rm -rf *'
    failClosed: true
    command: 'echo "blocked" && exit 1'

  # When you actually need the tool input, use a local script that reads
  # stdin. The script lives in the project (no copy under ~/.capa).
  - id: log-bash-commands
    on: beforeShell
    source: { type: local, path: scripts/log-bash.sh }
    # scripts/log-bash.sh:
    #   #!/usr/bin/env bash
    #   set -euo pipefail
    #   cmd=$(jq -r '.tool_input.command // .command // empty')
    #   printf '%s %s\n' "$(date -u +%FT%TZ)" "$cmd" >> "$HOME/.capa/audit.log"

  # Source pulled from a pinned GitHub path; capa pins the resolved SHA in
  # capabilities.lock under the new `hooks:` section.
  - id: lint-staged
    on: afterFileEdit
    source:
      type: github
      def:
        repo: acme/dev-toolkit::hooks/lint-staged.sh:v2.0.0
```

Per provider, hook entries land in:

| Provider | Config | Format | Wrapper |
| --- | --- | --- | --- |
| `claude-code` | `.claude/settings.local.json` → `hooks` (per-clone; add it to `.gitignore`) | JSON map keyed by event → `[{ matcher, hooks: [...] }]` | `name: capa:<id>` |
| `cursor` | `.cursor/hooks.json` (standalone) | `{ version: 1, hooks: { ... } }` envelope | `name: capa:<id>` |
| `codex` | `.codex/config.toml` → `[hooks]` | TOML's nested array-of-tables (`[[hooks.<Event>]] matcher = "..."` + `[[hooks.<Event>.hooks]] type = "command" command = "..."`) — same matcher-grouped envelope as Claude | `name: capa:<id>` (Codex's serde deserialiser ignores unknown fields, so the tag round-trips safely) |
| `gemini-cli` | `.gemini/settings.json` → `hooks` | JSON map (claude-style) | `name: capa:<id>` |
| `antigravity` | `.agents/hooks.json` (standalone) | JSON map keyed by hook name → `{ <Event>: [...] }`; tool events use `{ matcher, hooks }` groups. Command hooks only. | top-level key `capa:<id>` |

Claude Code hooks go to the uncommitted `settings.local.json` because capa's hook commands are machine-specific; capa moves its tagged entries out of an older `.claude/settings.json` on the next install and leaves your own hooks and `permissions` there. A `--passthrough` install removes an identical copy of each hook it writes (same event, matcher, name and command) from `.claude/settings.json`, so it doesn't run twice. Capa does not edit `.gitignore`, so add `.claude/settings.local.json` yourself. Codex, Gemini CLI, Cursor and Antigravity have no per-clone hooks file, so capa keeps writing their shared file and warns when git tracks it; teammates should run `capa install` rather than rely on the committed copy. After moving out of `.claude/settings.json`, install also notes how many of your own hooks are still there (the bootstrap skill can bring them into `capabilities.yaml`). Providers without a hooks integration (most of the rest of the registry) emit a warning and skip — `capa install` never fails on unsupported hooks. `capa clean` and `capa install` (via the `prune-orphan-hooks` task) keep their own entries in sync without disturbing entries you authored by hand.

## Plugins Section

Remote plugin packages that capa **unpacks** into the same primitives as everything else: skills, servers/tools, rules, sub-agents, and hooks. Capa does **not** install plugins as opaque units.

Supported manifests today: **Claude** (`.claude-plugin/`), **Cursor** (`.cursor-plugin/`), and **[Agent Plugins](https://agent-plugins.org/specification)** (root `plugin.json` with `"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"`), tried in that order. An Agent Plugins package contributes only `skills/` and `mcp.json` servers (`stdio` and `streamable-http`; `sse` is skipped). Manifest or `mcp.json` problems are install warnings, and a broken `mcp.json` never blocks the skills. `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` expand in `args`, `env` values and `cwd`; `${PLUGIN_DATA}` is `~/.capa/plugin-data/<projectId>/<slug>-<hash>/`, where the hash comes from the plugin's declared source (not its own `name`); it survives plugin updates, and is deleted by `capa install` once the plugin is no longer declared and by `capa clean`. If no manifest is found, discover-mode still scans `skills/`, `commands/`, `agents/`, `hooks/`, `rules/`, and `.mcp.json`. Unsupported artifacts (LSP, themes, monitors, …) produce install warnings and are skipped.

Plugin tools and skills are NOT auto-exposed to the agent — declare the tools you want under the top-level `tools` section and the skills you want under `skills` with `type: plugin`. Plugin-sourced rules / hooks / sub-agents flow through the normal install tasks (shown locked/badged in the Web UI).

**Fields:**
- `id` (optional): Stable identifier; derived from the `@`/`::` suffix in `def.repo` or from the last repo segment when absent.
- `type` (required): `github` or `gitlab`.
- `def.repo` (required): Repository reference. Three accepted shapes (same grammar as skills):
  - `owner/repo` — manifest at the repo root
  - `owner/repo@plugin-name` — recursive search; matches a plugin directory's basename or the manifest's `name` field. Single segment, no slashes.
  - `owner/repo::path/inside/repo` — exact subpath inside the repo
  GitLab nested groups (`group/subgroup/project[...]`) are supported in all three shapes.
- `def.subpath` (optional, legacy): Equivalent to writing `def.repo: owner/repo::<subpath>`. Kept for back-compat — `capa add` always emits the combined-string form. Cannot be combined with a `::` / `@` suffix in `def.repo`.
- `def.version` (optional): Tag or branch to checkout.
- `def.ref` (optional): Commit SHA to pin to.
- `def.description` (optional): Human-readable description.
- `servers` (optional): Per-server aliasing, keyed by the server name in the plugin manifest's `mcpServers` section.
  - `as`: Stable capa server id override. Defaults to the manifest server key when omitted (e.g. a plugin manifest server keyed as `slack` is reachable at `@slack` by default).

> CLI shortcut: `capa add --plugin owner/repo@code-review` writes `def.repo: owner/repo@code-review`, and `capa add --plugin owner/repo::plugins/code-review` writes `def.repo: owner/repo::plugins/code-review`. Both accept `:version` / `#sha` pinning suffixes (stored separately in `def.version` / `def.ref`).

```yaml
plugins:
  - id: my-plugin
    type: github
    def:
      repo: some-org/my-plugin
      version: v1.0.0

  - id: tools-bundle
    type: github
    def:
      repo: another-org/tools-bundle
      ref: abc123def0

  - id: frontend-design
    type: github
    def:
      repo: anthropics/claude-plugins-official::plugins/frontend-design

  # Recursive search alternative: capa walks the snapshot for any plugin
  # manifest whose containing-directory basename or `name` field is
  # "code-review". Useful for multi-plugin repos where the path may shift.
  - id: code-review
    type: github
    def:
      repo: anthropics/claude-code@code-review

  - id: slack-plugin
    type: github
    def:
      repo: slackapi/slack-mcp-plugin
    # The 'servers' clause can be omitted entirely. Include it only to
    # rename a plugin server (e.g. to resolve collisions).
    servers:
      slack-server:
        as: slack

  - id: devops-skills
    type: gitlab
    def:
      repo: acme/platform/team/services/devops-skills
      version: v1.0.1

  # Any other git host: the clone URL, plus an optional subpath.
  - id: deploy-tools
    type: git
    def:
      url: https://git.example.com/team/tools.git
      subpath: plugins/deploy
      version: v2.0.0
```

Plugins are resolved during `capa install`. The plugin manifest is fetched from the repository; skill files are copied onto disk for each provider; MCP servers are registered; rules / sub-agents / hooks from the plugin are merged into the install pipeline (`${CLAUDE_PLUGIN_ROOT}` in hook scripts is rewritten to the stable plugin copy under `~/.capa/plugins/<projectId>/`). Plugin tools must be declared explicitly in the top-level `tools` section using `@server-id` references; plugin skills are activated via `type: plugin` skill entries (capa warns when a `type: plugin` skill id does not match any plugin manifest skill).

The `servers` field lets you rename plugin servers so skills can `requires:`-bind to plugin tools via stable aliases:

```yaml
tools:
  - id: post_message
    type: mcp
    description: Post a message to a Slack channel
    def:
      server: "@slack"
      tool: slack_post_message

skills:
  - id: my-slack-helper
    type: github
    def:
      repo: my-org/skills@slack-helper
      requires:
        - "@slack.post_message"
        - "@slack.list_channels"
```

For full YAML examples of every skill type, server type, security block, requiresCommands, tool defaults/group, rules, plugins, and agents schema, see the original capability file docs or the examples in `references/workflows-and-examples.md`.
