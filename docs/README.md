# CAPA Maintainer Docs

This folder is for people working **on** capa, not people using it. End-user docs
(getting started, the capabilities schema reference, the registry catalog) live
in a separate repo and are published at <https://capa.sh/getting-started/introduction/>. Anything
that explains how capa is wired together internally — install pipeline ordering,
per-provider quirks, lockfile semantics, the database schema, etc. — belongs
here.

> If you're trying to learn capa as a user, read the top-level
> [`README.md`](../README.md) instead.

## Contents

- [Installation pipeline](#installation-pipeline) — how `capa install` parses
  the capabilities file and writes per-provider artifacts, and how
  `capa clean` rolls those artifacts back.
- [Key abstractions](#key-abstractions) — the provider registry, marker
  blocks, the managed-files table, and the lockfile.
- [Plugin discovery and unpack](#plugin-discovery-and-unpack) — how capa
  consumes upstream plugin repos and decomposes them into the same
  primitives every other capability uses.
- [Providers](#providers) — entry point into the per-provider docs and the
  compatibility matrix.

---

## Installation pipeline

`capa install` is implemented as an ordered list of tasks declared in
[`src/cli/commands/install-tasks/index.ts`](../src/cli/commands/install-tasks/index.ts).
Each task receives a shared `InstallCtx` (see
[`install-tasks/context.ts`](../src/cli/commands/install-tasks/context.ts))
that accumulates resolved capabilities, lockfile state, managed-files tracking,
warnings, and errors as the pipeline progresses. Order matters — most tasks
depend on state set by an earlier task.

### Install flow

```mermaid
flowchart TD
    Start([capa install]) --> Detect[Detect capabilities file<br/>root / .config / .config/capabilities<br/>toml → yaml → json]
    Detect --> Parse[Parse capabilities file<br/>parseCapabilitiesFile]
    Parse --> EnsureServer[Ensure local server is running<br/>ensureServer]
    EnsureServer --> ResolveProviders[Resolve providers list<br/>flag → file → DB → detect]
    ResolveProviders --> InitCtx[Build InitCtx:<br/>db, lockBuilder, mcpUrl, …]

    InitCtx --> ReqCmds{requiresCommands<br/>defined?}
    ReqCmds -- yes --> Verify[verify-prerequisites<br/>check CLI binaries via --version]
    ReqCmds -- no --> Plugins
    Verify --> Plugins

    Plugins{capabilities.plugins<br/>set?}
    Plugins -- yes --> ResolvePlugins[resolve-plugins<br/>clone plugin repos, parse manifests,<br/>merge skills/servers/tools into<br/>ctx.capabilitiesToUse]
    Plugins -- no --> ValidatePlugins
    ResolvePlugins --> ValidatePlugins

    ValidatePlugins{type: plugin skills<br/>or resolvedPlugins?}
    ValidatePlugins -- yes --> ValidatePluginConfig[validate-plugin-config<br/>warn on unreferenced plugin servers]
    ValidatePlugins -- no --> Env
    ValidatePluginConfig --> Env

    Env{--env flag<br/>set?}
    Env -- yes --> LoadEnv[load-env<br/>parse .env, persist<br/>variables to DB]
    Env -- no --> Cleanup
    LoadEnv --> Cleanup

    Cleanup[check-removed-skills<br/>rm skill dirs no longer<br/>in capabilities] --> InstallSkills

    InstallSkills[install-skills<br/>fetch GitHub/GitLab snapshots,<br/>copy SKILL.md trees into each<br/>provider's skillsDir]
    InstallSkills --> WriteLock

    WriteLock[write-lockfile<br/>prune to current skill+plugin IDs,<br/>persist capabilities.lock]
    WriteLock --> AgentInstr

    AgentInstr{capabilities.agents<br/>set?}
    AgentInstr -- yes --> InstallAgentInstr[install-agent-instructions<br/>render base + additional snippets<br/>into AGENTS.md / CLAUDE.md / …]
    AgentInstr -- no --> PruneRules
    InstallAgentInstr --> PruneRules

    PruneRules[prune-orphan-rules<br/>delete rule files & marker blocks<br/>no longer in capabilities] --> InstallRules

    InstallRules{capabilities.rules<br/>set?}
    InstallRules -- yes --> WriteRules[install-rules<br/>provider has rules dir → write file,<br/>else → fold into instructions<br/>file as marker block]
    InstallRules -- no --> ConfigureTools
    WriteRules --> ConfigureTools

    ConfigureTools[configure-tools<br/>POST capabilities to local server,<br/>validate MCP/command tools] --> RegisterMcp

    RegisterMcp{tools or<br/>sub-agents present?}
    RegisterMcp -- yes --> Register[register-mcp-server<br/>write capa MCP entry into each<br/>provider's MCP config]
    RegisterMcp -- no --> Unregister[unregister capa entry<br/>nothing left to expose]
    Register --> Subagents
    Unregister --> Subagents

    Subagents[install-subagents<br/>purge stale entries,<br/>unregister removed agents,<br/>register current agents +<br/>write subagent files + snippets]
    Subagents --> PruneHooks

    PruneHooks[prune-orphan-hooks<br/>delete capa-tagged hook entries<br/>no longer in capabilities,<br/>rm materialised scripts under<br/>~/.capa/hooks/<projectId>/] --> InstallHooks

    InstallHooks{capabilities.hooks<br/>set?}
    InstallHooks -- yes --> WriteHooks[install-hooks<br/>resolve sources to<br/>~/.capa/hooks/<projectId>/,<br/>upsert capa:&lt;id&gt; entries in<br/>provider hooks config]
    InstallHooks -- no --> Creds
    WriteHooks --> Creds

    Creds{configureResult<br/>needs creds?}
    Creds -- yes --> OpenBrowser[open-credential-setup<br/>open web UI for missing<br/>variables or OAuth2 connect]
    Creds -- no --> Done
    OpenBrowser --> Done([Summary printed,<br/>db closed])
```

### Task reference

Each task lives in its own file under
[`src/cli/commands/install-tasks/`](../src/cli/commands/install-tasks/). The
table below is a quick map of what each task reads/writes.

| Task | File | Reads | Writes |
| --- | --- | --- | --- |
| `verify-prerequisites` | `verify-prerequisites.ts` | `capabilities.options.requiresCommands` | exits on missing CLI |
| `resolve-plugins` | `resolve-plugins.ts` | `capabilities.plugins`, lockfile, snapshot cache | `ctx.capabilitiesToUse`, lock entries, temp dirs |
| `validate-plugin-config` | `validate-plugin-config.ts` | merged capabilities | warnings |
| `load-env` | `load-env.ts` | `.env`, `extractAllVariables(...)` | `db.setVariable` per `${VAR}` |
| `check-removed-skills` | `check-removed-skills.ts` | DB managed-files, current skill IDs | rm skill dirs |
| `install-skills` | `install-skills.ts` | `capabilities.skills`, snapshot cache | per-provider skill dirs, lock entries |
| `write-lockfile` | `write-lockfile.ts` | `lockBuilder` | `capabilities.lock` (or rm if empty) |
| `install-agent-instructions` | `install-agent-instructions.ts` | `capabilities.agents` | `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, … |
| `prune-orphan-rules` | `prune-orphan-rules.ts` | DB managed-files, current rule IDs | rm rule files/marker blocks |
| `install-rules` | `install-rules.ts` | `capabilities.rules`, snapshot cache | per-provider rules dir **or** marker blocks in instructions file |
| `prune-orphan-hooks` | `prune-orphan-hooks.ts` | DB `managed_hooks`, current hook IDs | rm capa-tagged hook entries from provider configs, rm scripts in `~/.capa/hooks/<projectId>/` |
| `install-hooks` | `install-hooks.ts` | `capabilities.hooks`, snapshot cache, lockfile | provider hook config (`.claude/settings.local.json`, `.cursor/hooks.json`, `.codex/config.toml`, `.gemini/settings.json`, `.agents/hooks.json`), `~/.capa/hooks/<projectId>/<hookId>` script files, `managed_hooks` rows, lock entries |
| `configure-tools` | `configure-tools.ts` | merged capabilities | POSTs to `/api/projects/:id/configure`, stores `configureResult` |
| `register-mcp-server` | `register-mcp-server.ts` | provider registry, mcpUrl | provider MCP config (`.cursor/mcp.json`, `.mcp.json`, …) |
| `install-subagents` | `install-subagents.ts` | `capabilities.subagents`, DB sub-agents | sub-agent files, sub-agent MCP entries, instructions snippets |
| `open-credential-setup` | `open-credential-setup.ts` | `configureResult` | opens browser |

### Clean flow

`capa clean` ([`src/cli/commands/clean.ts`](../src/cli/commands/clean.ts)) is
the inverse of install. It uses the **database** (not the on-disk
`capabilities.yaml` alone) as the source of truth for what to remove, because
the user may have already edited or deleted entries. Order matters: managed
files are removed before sub-agents are unregistered so failures part-way
through still converge on a clean state on the next run.

```mermaid
flowchart TD
    Start([capa clean]) --> Parse[Parse capabilities file<br/>just for rule IDs]
    Parse --> Resolve[Resolve providers<br/>resolveProvidersForClean]
    Resolve --> RmManaged[1. Remove managed files<br/>iterate db.getManagedFiles]
    RmManaged --> CleanInstr[2. Clean agent instructions<br/>strip every capa:* marker block<br/>from AGENTS.md / CLAUDE.md / …]
    CleanInstr --> CleanRules[3. Clean rules<br/>rm rule files in provider dirs<br/>+ rule marker blocks]
    CleanRules --> CleanHooks[4. Clean hooks<br/>rm capa:* hook entries from<br/>provider hooks config +<br/>rm ~/.capa/hooks/&lt;projectId&gt;/]
    CleanHooks --> RmLock[5. Remove capabilities.lock]
    RmLock --> UnregSub[6. Unregister sub-agents<br/>rm MCP entries +<br/>instruction snippets]
    UnregSub --> UnregMcp[7. Unregister capa MCP<br/>delete capa entry from each<br/>provider's MCP config]
    UnregMcp --> RmProject[8. Remove project row<br/>db.deleteProject]
    RmProject --> Done([Cleanup complete])
```

### Key abstractions

- **Provider registry** (`src/shared/providers/registry.ts`). The single source
  of truth for everything per-provider: skills dir, MCP config path, rules dir,
  sub-agents dir, plugin manifest paths, etc. Every install/clean task reads
  from this registry rather than hard-coding provider IDs. Add a new provider
  here and the rest of the pipeline picks it up automatically — subject to
  which optional fields you populate (see the
  [compatibility matrix](./providers/README.md#compatibility-matrix) and
  the per-provider pages under [`docs/providers/`](./providers/)).

- **Marker blocks**. Rules and sub-agents are folded into instruction files
  using HTML comment markers (`<!-- capa:start:rule:foo --> … <!-- capa:end:rule:foo -->`).
  See `agents-file.ts` and `rules-installer.ts` — both implement the same
  `upsertSnippet` / `removeSnippet` / `listCapaSnippetIds` pattern.

- **Managed-files table**. `db.addManagedFile(projectId, absPath)` records
  anything capa wrote outside marker blocks (skill dirs, rule files). Both
  `check-removed-skills` and `prune-orphan-rules` use it to find files to
  delete on the next install when entries disappear from the capabilities
  file. `capa clean` iterates the same table.

- **Managed-hooks table**. `managed_hooks(project_id, provider_id, hook_id,
  config_path, locator, script_path)` tracks every hook entry capa wrote
  into a provider config (`.claude/settings.local.json`,
  `.cursor/hooks.json`, `.codex/config.toml`, `.gemini/settings.json`,
  `.agents/hooks.json`). The
  `locator` is a JSON pointer (or TOML path) into the file so prune/clean
  can edit a single entry surgically without disturbing user-authored
  ones. `script_path` points at the materialised body under
  `~/.capa/hooks/<projectId>/<hookId>` for `inline` / `remote` /
  `github` / `gitlab` sources, and is `NULL` for inline-command hooks
  and `source: { type: local }` hooks (which reference the user's file
  in place and must never be deleted on clean). `prune-orphan-hooks`,
  `install-hooks`, and `capa clean` all read and mutate this table.

- **Capabilities discovery**. CAPA looks for `capabilities.{toml,yaml,json}` at
  the project root, then `.config/capabilities.*`, then
  `.config/capa/config.*` (toml preferred over yaml over json within a
  location). Multiple matches produce a warning; the first in that order wins.
  `capa init` still writes root `capabilities.yaml` by default.
- **Lockfile**. `capabilities.lock` (co-located with the winning capabilities
  file, in the same format) pins resolved commit SHAs for every
  `github`/`gitlab` skill, plugin, and hook source. The reader recognizes YAML, JSON, and TOML at the active path without writing or moving files. Wrap uses a private root lock. Unrelated locks stay untouched. The lockfile is built
  incrementally during install (`ctx.lockBuilder.upsertSkill / upsertPlugin
  / upsertHook`) and pruned to the current set of IDs. It is written once
  after skills and again after hooks, since hook pins resolve later.
  An entry is reused while its requested `version`/`ref` still matches the
  capabilities file. Floating requests (unpinned, or a branch `version`) move
  to the newest commit; a `ref` sha or tag `version` is a hard pin that
  `capa upgrade` leaves alone. Any request without a lock pin and without a
  `ref` fetches the cached mirror before resolving, so a branch tip is never
  stale. `capa upgrade [ids...]` drops the pins (all, or the ids given) via
  `LockfileBuilder.forget` before install, keeping `providerConfig` and the
  cache; a pin whose upgrade fails is written back unchanged. `--no-cache`
  disables lockfile lookups and wipes the per-repo snapshot cache.
- **Web UI uploads**. Local skill/rule/agent uploads go to `.capa/imports/`
  when the winning capabilities file is at the project root, or to
  `.config/capa/{skills,rules,instructions}/` when it is under
  `.config`. Existing uploaded assets and references stay untouched.

- **Local source paths**. Skills resolve from the project root. Rules and agent
  instructions resolve from the selected configuration's directory. Browse keeps
  navigation project-relative and translates selections into the appropriate
  stored path. It shows the root `.config` directory while hiding other hidden
  entries. Agent sources can traverse to other files inside the trusted source
  project, but cannot escape through parent paths or symlinks. Wrap uses its real
  source project for reads and its private working directory for generated output.
- **Configuration watchers**. Directory events trigger discovery and update
  watches for newly created configuration directories. The 1.5-second backup
  poll normally checks only the active file. If a creation event is missed while
  the active file stays unchanged, a new candidate can remain undiscovered until
  another relevant event, explicit refresh, or server restart.
- **Moving configuration**. Move the lock alongside the configuration to retain
  pins, and adjust config-relative rule/instruction paths. No automatic migration
  occurs. TOML writes reject values that the installed writer/reader cannot
  preserve and leave the original file unchanged on representation failure.

---

## Plugin discovery and unpack

Capa does **not** install plugins as units; the
[provider compatibility matrix](./providers/README.md#compatibility-matrix)
is the authoritative description of what ends up on disk. A
`capabilities.plugins` entry is a *source* — typically a git repo — that
capa clones, inspects, and decomposes into the same primitives every
other capability uses
(`skills`, `servers`, `rules`, `subagents`, `hooks`). Those primitives are then merged into
`ctx.capabilitiesToUse` and flow through the same `install-skills`,
`install-rules`, `register-mcp-server`, `install-subagents`, `install-hooks`
tasks as if the user had written them inline. The web UI shows plugin-sourced
entries with a source badge and lock (same pattern as plugin skills/servers).

The discovery pipeline lives in
[`src/cli/commands/plugin-install.ts`](../src/cli/commands/plugin-install.ts)
and [`src/shared/plugin-manifest/detect.ts`](../src/shared/plugin-manifest/detect.ts):

1. **Resolve the source.** `resolvePlugins` clones (or reuses a cached
   snapshot of) each plugin repo and computes a lockfile entry.
2. **Find the manifest.** `detectAndParseManifest` walks the provider
   registry, asking each integrated provider for its
   `pluginManifestPaths`. The first matching file inside the repo wins.
   Claude-shaped manifests are hoisted to the front of the queue because
   many real-world plugins ship both `.claude-plugin/plugin.json` and
   `.cursor-plugin/plugin.json`, and only the Claude variant carries a
   complete OAuth2 block. A root `plugin.json` in the vendor-neutral
   [Agent Plugins](https://agent-plugins.org/specification) format is
   tried last, and only counts when its `$schema` is
   `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`.
3. **Parse it.** The matched provider either declares a custom
   `parsePluginManifest` callback or the parser falls back to the two
   built-in shapes: `parseClaudeManifest` (also used for Codex's
   `.codex-plugin/plugin.json`, same shape) and `parseCursorManifest`.
   Agent Plugins manifests go through `parseAgentPluginsManifest`
   (see [Agent Plugins](#agent-plugins) below). Any other format is
   currently unsupported — see
   [Plugin format support](#plugin-format-support) below.
4. **Discover-mode fallback.** If no manifest is found, capa still scans
   for `skills/` (or a root `SKILL.md`), `commands/`, `agents/`, `hooks/`,
   `rules/`, and `.mcp.json` and treats them as a claude-shaped
   pseudo-manifest.
5. **Decompose and merge.** The `UnifiedPluginManifest` exposes
   `skillEntries`, `commandEntries` (legacy flat skills → synthetic skill
   dirs), `mcpServers`, `agentEntries` → `subagents`, `hookEntries` →
   `hooks`, and `ruleEntries` → `rules`. Unsupported artifacts
   (LSP, monitors, themes, …) produce install warnings and are skipped.
   There is no separate plugin-write step for rules/hooks/subagents —
   later install tasks own provider files.

### Harness variants

Many plugin repos ship one variant per harness (`.claude-plugin/`,
`.cursor-plugin/`, `.codex-plugin/`), each with its own hooks. The winning
manifest from step 2 supplies skills, MCP servers and agents; hooks come
from **every** variant, each tagged with its harness:

- A hook installs only on the harnesses whose variant declared it. Two
  variants declaring the same hook (same body after path rewriting) share
  one entry scoped to both. A harness without a variant gets no hooks.
- A present but empty `hooks` key (`hooks: {}`) means "no hooks for this
  harness". Without the key, the variant reads `hooks/hooks.json`.
- Only files a variant manifest references are read. Project config in the
  plugin repo (`.codex/hooks.json`, `.cursor/hooks.json`) is never loaded.
- Every harness's plugin-root placeholder (`${CLAUDE_PLUGIN_ROOT}`,
  `${CURSOR_PLUGIN_ROOT}`, Codex's `${PLUGIN_ROOT}`, from each provider's
  `pluginRootVars`) is rewritten to the stable plugin copy, and exported
  for hooks that read it at runtime. An unknown `${..._PLUGIN_ROOT}` is
  left as written, with a warning.
- Claude Code UI `modules` in a hooks file are reported as the skipped
  artifact `ui-modules (Claude Code only)`.

Rules follow the same idea. A harness's **native** rules are the files in
its own `rules.dir` inside the plugin (`.cursor/rules`, `.windsurf/rules`,
`.kiro/steering`, `.qoder/rules`, `.agents/rules`, `.claude/rules`) and
whatever a non-winning variant manifest's `rules` key points at. They
install for that harness only. **Generic** rules (`rules/` or the winning
manifest's `rules` key) install for every active harness that brought none
of its own. A rule id shipped in several dirs gets the harness as a suffix
(`ponytail-windsurf`). Context files in the plugin repo (`AGENTS.md`,
`CLAUDE.md`, `GEMINI.md`) are never read as rules.

### Plugin format support

Four manifest schemas are wired up today: Claude (`.claude-plugin/`),
Cursor (`.cursor-plugin/`), Codex (`.codex-plugin/`, Claude's shape) and
Agent Plugins (root `plugin.json`). The `pluginManifestPaths` declarations
on the Claude, Cursor and Codex provider entries are the inputs to step 2 above; Agent Plugins is not tied to a
provider, so `detect.ts` appends it to the search order itself.

Several other providers ship their own plugin manifest formats
(`.augment-plugin/plugin.json`, `.factory-plugin/plugin.json`,
`.kode-plugin/plugin.json`). We deliberately do **not** declare them in
the registry today because step 3 would fall through silently — capa
would find the manifest, fail to dispatch to a parser, and silently
return no capabilities. The registry comments on
[`augment`](../src/shared/providers/registry.ts), `droid`, and `kode`
record this and the
[`Plugin manifest declarations are gated on parser support`](../src/shared/providers/__tests__/registry.test.ts)
test asserts the rollback can't regress unintentionally.

To onboard a new plugin format, either:

- Confirm the schema is identical to Claude or Cursor's and reuse the
  existing parser via `pluginProviderId: 'claude' | 'cursor'`, or
- Add a `parsePluginManifest(repoRoot, data, manifestDir)` callback to
  the provider entry that returns a `UnifiedPluginManifest`.

The per-provider pages flag manifest formats that are documented but not
yet wired up (currently Augment, Droid, Kode).

### Agent Plugins

[Agent Plugins v1.0.0](https://agent-plugins.org/specification) defines a
root `plugin.json`, skills in `skills/`, and MCP servers in `mcp.json`.
[`agent-plugins-parser.ts`](../src/shared/plugin-manifest/agent-plugins-parser.ts)
reads only those fixed locations: `.mcp.json`, `commands/`, `agents/`,
`hooks/`, `rules/` and reverse-domain extension directories are ignored,
and the plugin's `provider` is reported as `agent-plugins`.

- **Lenient validation.** `plugin.json` is checked by hand against the
  closed schema (unknown fields, `name` rules, field types, `author`,
  `extensions`). Every problem is an install warning, never a failure.
- **Per-component failure.** An `mcp.json` that is not valid JSON, has the
  wrong `$schema`, or has unknown top-level fields disables MCP for that
  plugin but keeps its skills. An invalid server entry (unknown field,
  shell-string `command`, bad `cwd` form, non-HTTPS remote URL, URL
  credentials, duplicate header names) is skipped with a warning while the
  other servers load.
- **Remote hosts.** A remote `url` may target loopback (`localhost`,
  `127.0.0.0/8`, `::1`, plain `http` allowed) for local dev servers, but
  not private (RFC 1918, CGNAT, `fc00::/7`), link-local (`169.254.0.0/16`,
  `fe80::/10`) or cloud metadata hosts. This reuses `isBlockedHostnameOrIp`
  from [`safe-remote-url.ts`](../src/shared/safe-remote-url.ts) and checks
  the URL as written, without DNS.
- **Transports.** `stdio` and `streamable-http` are supported. `sse`
  (legacy HTTP+SSE) is skipped with a warning because capa's HTTP
  transport speaks Streamable HTTP only.
- **Placeholders.** `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are expanded
  once, non-recursively, in `args`, `env` values and `cwd` only (a
  `command` containing them stays literal). Any other `${...}` in
  `command`, `args`, `env` values or `cwd`, and any `${` at all in
  `url` or header values, skips the server with a warning: capa and native
  clients would otherwise fill them from the user's variables or
  environment and hand the plugin the user's secrets.
- **Commands.** A `./` `command` resolves against the plugin root. A bare
  name must match `[A-Za-z0-9._+-]+` and is looked up on `PATH`; on
  Windows the server's `cwd` is searched before `PATH`. `cwd` defaults
  to the plugin root, and `PLUGIN_ROOT` / `PLUGIN_DATA` are always set in
  the server's environment.
- **Containment.** A `./` `command` and a `./` or `${PLUGIN_ROOT}` `cwd`
  must stay inside the plugin root (checked lexically and after resolving
  symlinks), and a `${PLUGIN_DATA}` `cwd` must stay inside the data dir.
  Both checks reuse `assertInsideProjectRoot` from
  [`install-path-guard.ts`](../src/shared/install-path-guard.ts).
  `mcp.json` is read through one descriptor, and the read is rejected
  unless the path still names that file inside the plugin root after the
  open.
- **Plugin data dir.** `${PLUGIN_DATA}` is
  `~/.capa/plugin-data/<projectId>/<slug>-<hash>/`, created when a stdio
  server from the plugin is merged. The slug comes from the plugin entry
  and the hash from its declared source (platform, repo, subpath, search
  name, `id`), never from the plugin's own `name`, so a different plugin
  can't inherit the dir. It sits outside `~/.capa/plugins/<projectId>/`
  so plugin updates keep it; `capa install` deletes it once the plugin
  is no longer declared, and `capa clean` deletes the project's data dirs.
- **Output.** Control characters are stripped from plugin install
  warnings, and plugin-supplied keys are quoted, so a plugin can't send
  terminal escape sequences through them.

---

## Providers

Per-provider documentation lives under [`docs/providers/`](./providers/),
one markdown file per provider. The catalogue is intentionally split out
so a maintainer (or an LLM) can load just the provider they care about
without scanning a 400-line catch-all.

- [Provider docs index](./providers/README.md) — landing page with the
  full [compatibility matrix](./providers/README.md#compatibility-matrix),
  providers grouped by integration tier (full / partial / held back / not
  integrated), the per-page conventions, and the research methodology.

What capa actually does for each feature depends on which optional fields
are set on the `ProviderIntegration` entry in
[`src/shared/providers/registry.ts`](../src/shared/providers/registry.ts).
That registry — together with [`src/types/providers.ts`](../src/types/providers.ts)
which defines the field shapes — remains the source of truth; the docs
under `docs/providers/` are the human-readable view of the same data.
