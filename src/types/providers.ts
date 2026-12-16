import type { CanonicalHookEvent } from './hooks';

/**
 * How to register capa's MCP server with a provider's configuration file.
 * All fields are pure data — no functions.
 */
export interface McpIntegration {
  /** Config file path relative to project root (e.g. '.cursor/mcp.json'). */
  configPath: string;
  /** File format used by this provider's MCP config. */
  format: 'json' | 'toml';
  /** Top-level key that holds the server map (e.g. 'mcpServers', 'mcp_servers', 'servers'). */
  serversKey: string;
  /** Key used for capa's main entry (usually 'capa'). */
  serverKey: string;
  /** The key inside the server entry that holds the URL (e.g. 'url'). */
  entryUrlKey: string;
  /** Transport discriminator written as the entry's `type` field, for providers that require it. */
  entryType?: string;
  /** Static fields merged into the server entry (e.g. { enabled: true }). */
  entryExtraFields?: Record<string, unknown>;
  /** Whether per-sub-agent MCP entries ('capa-{id}') can coexist with the main entry. */
  supportsSubAgentEntries: boolean;
  /** Fallback config path when the primary `configPath` doesn't exist. */
  defaultMcpFallbackPath?: string;
  /** Env var name that points to the provider's plugin root (e.g. `CURSOR_PLUGIN_ROOT`). */
  pluginRootEnvVar?: string;
  /**
   * Top-level scope-fence written next to the MCP map so per-sub-agent MCP
   * entries are NOT auto-exposed to primary sessions. OpenCode is the
   * canonical example: every entry under the global `mcp` key is connected
   * for primary agents (Build, Plan, …) by default, so without this fence
   * users see a `capa-<id>_*` tool block from every sub-agent in the main
   * conversation. The companion `subagents.perAgentToolScope` re-allows
   * each sub-agent's own tools in its own agent file.
   *
   * Only applies to JSON-format configs. Idempotent — safe to re-write.
   *
   * Reference: https://opencode.ai/docs/mcp-servers/#per-agent
   */
  subAgentScopeFence?: {
    /** Top-level config key — `'permission'` (modern) or `'tools'` (deprecated, still works). */
    key: 'permission' | 'tools';
    /** Glob pattern matching sub-agent MCP tool names (e.g. `'capa-*_*'`). Must NOT match the main `capa_*` tools. */
    pattern: string;
    /** Deny value — `'deny'` for `permission`, `false` for `tools`. */
    value: 'deny' | false;
  };
}

/**
 * Launch config for a single `capa wrap` invocation (binary + kind + args).
 */
export interface WrapLaunchConfig {
  /** Executable to spawn (must be on PATH). */
  binary: string;
  /** CLI = blocking foreground; GUI = wait for app window (or interrupt). */
  kind: 'cli' | 'gui';
  /**
   * Extra args always passed to the binary.
   * GUI: inserted before the workspace path (e.g. Cursor `--new-window --wait`).
   * CLI: inserted before user passthrough args.
   */
  args?: string[];
}

/**
 * How `capa wrap <provider>` launches this provider from a shadow workspace.
 * Undefined when the provider is not wrappable.
 */
export interface WrapIntegration extends WrapLaunchConfig {
  /**
   * Extra tokens accepted by `capa wrap <token>` that launch this provider
   * with an alternate binary/kind (e.g. Cursor GUI vs `agent` CLI).
   */
  aliases?: Record<string, WrapLaunchConfig>;
}

/**
 * Where the provider reads its agent-instructions file (AGENTS.md, CLAUDE.md, etc.).
 */
export interface InstructionsIntegration {
  /** Filename relative to project root. */
  filename: string;
  /**
   * File the provider read before capa moved it to `filename` (Claude Code:
   * `CLAUDE.md`). capa strips its old blocks from it on install and clean.
   */
  legacyFilename?: string;
  /** Shown when `legacyFilename` still has user content, which can hide `filename`. */
  legacyFilenameHint?: string;
  /**
   * Provider-private instructions file (e.g. Gemini CLI's `GEMINI.md`). When
   * another active provider reads the same `filename`, this provider is
   * isolated onto `isolatedFilename` so rules and snippets meant for the
   * other readers never reach it. The choice depends only on the active
   * provider set, never on rule contents.
   */
  isolatedFilename?: string;
  /**
   * True when the provider also reads `<dir>/<filename>` in subdirectories,
   * so directory-scoped rules (`appliesTo: ["dir/**"]`) can be written as
   * nested instruction files instead of widening to the project root.
   */
  hierarchical?: boolean;
  /**
   * Provider setting that selects which instruction filenames are loaded
   * (e.g. Gemini CLI `context.fileName` in `.gemini/settings.json`). capa
   * merges the selected filename into it and records ownership in the
   * lockfile so `capa clean` removes only what capa added.
   */
  contextConfig?: InstructionsContextConfig;
}

/** Location of a provider's instruction-filename setting. */
export interface InstructionsContextConfig {
  /** Config file relative to project root. */
  configPath: string;
  format: 'json';
  /** Path of keys to the filename list (e.g. `['context', 'fileName']`). */
  keyPath: string[];
  /**
   * Filenames the provider loads when the setting is absent (Gemini:
   * `['GEMINI.md']`). capa keeps them when it creates the setting, so
   * existing default files aren't dropped.
   */
  defaultValue: string[];
}

/**
 * Where the provider reads per-rule files.
 */
export interface RulesIntegration {
  /** Directory relative to project root (e.g. '.cursor/rules'). */
  dir: string;
  /** File extension including the dot (e.g. '.mdc', '.md', '.instructions.md'). */
  extension: string;
  /** Whether a YAML frontmatter block is expected. */
  frontmatter: 'yaml' | 'none';
  /**
   * Maps rule fields to the provider's frontmatter key names.
   * Only relevant when frontmatter is 'yaml'.
   * e.g. { description: 'description', appliesTo: 'globs', alwaysApply: 'alwaysApply' }
   */
  fieldMap?: {
    description?: string;
    appliesTo?: string;
    alwaysApply?: string;
    /**
     * Optional value mapping for the alwaysApply field.
     * When present, `true` emits `trueValue` and `false`/undefined emits `falseValue`.
     * e.g. Windsurf: { trueValue: 'always_on', falseValue: 'model_decision' }
     */
    alwaysApplyValues?: { trueValue: string; falseValue: string };
  };
}

/**
 * One canonical→provider event mapping. Most providers use a simple rename
 * (`{ event: 'PreToolUse' }`), but some — e.g. Cursor — fold our `beforeShell`
 * onto the same event as `beforeTool` and disambiguate with a `matcherPrefix`.
 */
export type ProviderEventMapping =
  | { event: string }
  | { event: string; matcherPrefix: string };

/**
 * How a provider stores its hook configuration.
 *
 *   - `standalone`     : hook map lives in its own file
 *                        (e.g. Cursor `.cursor/hooks.json`).
 *   - `inline-config`  : hook map lives under a top-level key in a shared
 *                        settings file (e.g. Claude `.claude/settings.json` →
 *                        `hooks`, Codex `.codex/config.toml` → `hooks`).
 *   - `directory`      : one JSON file per hook in a directory.
 *
 * `local: true` marks a per-clone file that is not meant to be committed
 * (Claude `.claude/settings.local.json`). capa deletes it when removing its
 * own entries leaves it empty.
 *
 * `previousConfigPath` is where older capa versions wrote hooks. Passthrough
 * installs have no managed rows, so on each run capa drops its exact copy of
 * the hook from that file to keep it from firing twice.
 *
 * `envelope: 'cursor-v1'` triggers the `{ version: 1, hooks: { ... } }`
 * wrapper Cursor expects. Without it the file is the bare hooks map.
 */
export type HooksStorage =
  | {
      kind: 'standalone';
      configPath: string;
      format: 'json';
      envelope?: 'cursor-v1';
      local?: boolean;
    }
  | {
      kind: 'inline-config';
      configPath: string;
      format: 'json' | 'toml';
      hooksKey: string;
      local?: boolean;
      previousConfigPath?: string;
    }
  | { kind: 'directory'; dir: string; extension: '.json' };

/**
 * How to pull capa's activity correlation keys from provider hook stdin JSON.
 *
 * Pure data — `extractActivityCorrelation()` walks these field names (tried
 * in order; first non-empty string wins). Onboard a provider by declaring its
 * payload keys here; do not hardcode provider field names in the ingest path.
 *
 * - Cursor: `conversation_id` + `generation_id`
 * - Claude Code: `session_id` + `prompt_id`
 */
export interface ActivityCorrelationIntegration {
  /** Fields that identify a conversation / chat / session. */
  conversationIdFields: readonly string[];
  /**
   * Fields that identify a turn / generation within a conversation.
   * Empty when the provider has no turn id — UI falls back to heuristic runs.
   */
  generationIdFields: readonly string[];
}

/**
 * One stdin field → capa activity attribute mapping.
 *
 * Attribute keys are capa-stable (for future telemetry fan-out). Field names
 * are provider-specific and tried in order; first present value wins.
 */
export interface ActivityAttributeField {
  /** Stable capa attribute key (e.g. `model`, `provider_version`). */
  key: string;
  /** Provider stdin JSON keys to read. */
  fields: readonly string[];
  /**
   * Coercion:
   * - `string` (default): trim non-empty string
   * - `number` / `boolean`: typed primitives
   * - `json`: objects/arrays/primitives kept as JSON-serializable values
   */
  kind?: 'string' | 'number' | 'boolean' | 'json';
}

/**
 * Extra hook-stdin metadata to capture on every activity event.
 * Keep this to envelope / identity fields — not large tool outputs.
 */
export interface ActivityAttributesIntegration {
  attributes: readonly ActivityAttributeField[];
}

/**
 * Per-provider hooks integration descriptor.
 *
 * Pure data — every behavior is derived from these fields by the shared
 * `hooks-installer` and the per-shape entry serialisers in
 * `shared/providers/hook-handlers.ts`.
 */
export interface HooksIntegration {
  /** Where the provider reads its hook configuration. */
  storage: HooksStorage;
  /** Canonical → provider event name (subset is fine; missing events are skipped). */
  eventMap: Partial<Record<CanonicalHookEvent, ProviderEventMapping>>;
  /**
   * Selects the entry shape used to serialise hook entries. `claude` covers
   * every provider that uses the matcher-grouped layout (Claude Code, Gemini
   * CLI, Codex, Windsurf); the variant labels exist only as
   * future-proofing in case a provider diverges (e.g. extra fields). The
   * `cursor` shape is a flat array with `matcher`+`name` per entry.
   * `antigravity` keys the file by hook name (`{ "capa:<id>": { <event>: [...] } }`).
   *
   * Codex serialises through the same `claude` shape; the storage format is
   * what makes it land as TOML rather than JSON.
   */
  shape: 'cursor' | 'claude' | 'gemini' | 'windsurf' | 'antigravity';
  /**
   * When true the provider entry carries an opaque `name` field (used by capa
   * for the `capa:<hook-id>` tag, allowing surgical updates without disturbing
   * user-authored entries).
   */
  supportsNameTag: boolean;
  /**
   * True when command entries accept exec form (`command` + `args`, spawned
   * without a shell). Otherwise `args` are appended to `command` shell-quoted.
   */
  supportsExecArgs?: boolean;
  /**
   * Maps provider hook stdin fields → capa activity conversation/generation
   * ids. Omit until the provider's payload keys are known.
   */
  activityCorrelation?: ActivityCorrelationIntegration;
  /**
   * Maps provider hook stdin fields → capa activity attributes (model, etc.).
   * Omit until the provider's payload keys are known.
   */
  activityAttributes?: ActivityAttributesIntegration;
  /**
   * Stdin fields that hold the tool/shell result for after* events.
   * Tried in order; first present value wins (e.g. Cursor `tool_output`,
   * Claude Code `tool_response`).
   */
  activityResultFields?: readonly string[];
}

/**
 * Where the provider reads sub-agent definition files.
 */
export interface SubagentsIntegration {
  /** Directory relative to project root (e.g. '.cursor/agents'). */
  dir: string;
  /** File extension including the dot (e.g. '.md', '.toml'). */
  extension: string;
  /** File body format. */
  format: 'markdown-frontmatter' | 'toml';
  /** Static fields to include in the frontmatter (markdown) or top-level (toml). */
  fields?: Record<string, string | boolean | number>;
  /** For TOML format: the key name used for the body text (e.g. 'developer_instructions'). */
  bodyField?: string;
  /**
   * Frontmatter key holding a provider-native tool allow-list, for providers
   * whose agent format has one. Set only when the provider documents it —
   * an allow-list capa invents would silently narrow the agent's tools.
   *
   * `mcpPattern` ({id} → sub-agent id) is appended to the list so the agent
   * keeps reaching its own `capa-{id}` MCP endpoint, which an allow-list
   * would otherwise exclude.
   */
  nativeTools?: {
    key: string;
    mcpPattern: string;
  };
  /**
   * Per-sub-agent re-allow rule, paired with `mcp.subAgentScopeFence`.
   * When set, capa emits a nested `<key>: { <pattern>: <value> }` block in
   * each sub-agent's frontmatter so the agent can reach its own MCP tools
   * after the global fence denies them. `{id}` is replaced with the
   * sub-agent id.
   *
   * Only used by markdown-frontmatter providers today.
   */
  perAgentToolScope?: {
    /** Frontmatter key — `'permission'` (modern) or `'tools'` (deprecated). */
    key: 'permission' | 'tools';
    /** Glob pattern with `{id}` placeholder (e.g. `'capa-{id}_*'`). */
    patternTemplate: string;
    /** Allow value — `'allow'` for `permission`, `true` for `tools`. */
    value: 'allow' | true;
  };
}

/**
 * Complete per-provider integration manifest. The single source of truth for
 * both skill-directory paths (ported from vercel-labs/skills) and CAPA-owned
 * integration points (MCPs, instructions, rules, subagents, plugins).
 *
 * All fields are pure data — no functions except the optional detectInstalled
 * and parsePluginManifest callbacks. For providers we don't fully integrate yet,
 * only the skill-path fields are populated; the optional integration fields
 * remain undefined.
 */
export interface ProviderIntegration {
  /** Provider id, matches entries in capabilities.providers[]. */
  id: string;
  /** Human-readable name shown in CLI output. */
  displayName: string;

  /** Project-local skills directory relative to project root (e.g. '.cursor/skills'). */
  skillsDir: string;
  /** Global (user-level) skills directory. Undefined if provider doesn't support global skills. */
  globalSkillsDir?: string;
  /** Detect whether this provider is installed on the system. */
  detectInstalled?: () => Promise<boolean>;
  /** When false, exclude from the universal-agents listing (e.g. replit). */
  showInUniversalList?: boolean;

  /** MCP server registration. Undefined if capa doesn't register MCPs for this provider yet. */
  mcp?: McpIntegration;
  /** Agent-instructions file management. */
  instructions?: InstructionsIntegration;
  /** Per-rule file management. */
  rules?: RulesIntegration;
  /** Sub-agent file management. */
  subagents?: SubagentsIntegration;
  /** Lifecycle-hook management. Undefined when capa doesn't install hooks for this provider. */
  hooks?: HooksIntegration;
  /** Plugin manifest paths relative to the plugin repo root (e.g. '.cursor-plugin/plugin.json'). */
  pluginManifestPaths?: string[];
  /**
   * Placeholders this harness expands to the plugin root in its plugin files
   * (e.g. `CURSOR_PLUGIN_ROOT`). capa rewrites `${VAR}` to its plugin copy and
   * exports the variable for hooks that read it at runtime.
   */
  pluginRootVars?: string[];
  /** Id used in the `PluginProvider` union (manifest enum); decouples registry id from manifest id. */
  pluginProviderId?: string;
  /**
   * Opt-in per-provider plugin-manifest parser.
   * @returns `UnifiedPluginManifest` from `plugin-manifest.ts` (not imported here to avoid circular deps).
   */
  parsePluginManifest?: (repoRoot: string, data: unknown, manifestDir?: string) => unknown;
  /** When true, install command purges stale `capa-{id}` MCP entries (currently hardcoded to Cursor only). */
  purgeStaleSubAgentMcp?: boolean;
  /** When true, sub-agent text is folded into the `instructions.filename` file instead of separate sub-agent files. */
  foldSubAgentsIntoInstructions?: boolean;
  /** When set, `capa wrap <id>` can launch this provider from a shadow workspace. */
  wrap?: WrapIntegration;
}
