// Database types

export interface Project {
  id: string;
  path: string;
  created_at: number;
  updated_at: number;
}

export interface Variable {
  id: number;
  project_id: string;
  key: string;
  value: string;
  created_at: number;
}

export interface ManagedFile {
  id: number;
  project_id: string;
  file_path: string;
  created_at: number;
}

export interface ToolInitState {
  id: number;
  project_id: string;
  tool_id: string;
  initialized: boolean;
  last_error: string | null;
  updated_at: number;
}

export interface MCPSubprocess {
  id: string;
  config_hash: string;
  pid: number | null;
  port: number | null;
  status: 'running' | 'crashed' | 'stopped';
  started_at: number;
  last_health_check: number;
}

export interface Session {
  session_id: string;
  project_id: string;
  skill_ids: string; // JSON array
  created_at: number;
  last_activity: number;
}

export type ToolCallStatus = 'running' | 'ok' | 'error';
/** Activity row kind — capa MCP tools plus provider-hook agent events. */
export const TOOL_CALL_KINDS = [
  'setup_tools',
  'search',
  'call_tool',
  'tool',
  'prompt',
  'shell',
  'file',
  'skill',
  'session',
  'subagent',
  'compact',
  'stop',
  'agent_mcp',
  'agent_tool',
] as const;

export type ToolCallKind = (typeof TOOL_CALL_KINDS)[number];

export interface ToolCallRecord {
  id: string;
  project_id: string;
  session_id: string | null;
  started_at: number;
  duration_ms: number | null;
  status: ToolCallStatus;
  /**
   * `shell` for capa sh; MCP client name / `mcp` for capa MCP;
   * provider id (e.g. `cursor`) for agent-activity hooks.
   */
  source: string | null;
  kind: ToolCallKind;
  tool_name: string;
  meta_tool: string | null;
  args_json: string | null;
  result_preview: string | null;
  /** UTF-8 byte length of the original (pre-truncate) result text. */
  result_bytes: number | null;
  /** Estimated tokens for the original result (~chars/4). */
  result_tokens: number | null;
  /** Provider-reported model input tokens (e.g. Cursor stop hook). */
  input_tokens: number | null;
  /** Provider-reported model output tokens. */
  output_tokens: number | null;
  /** Provider-reported cache read tokens. */
  cache_read_tokens: number | null;
  /** Provider-reported cache write tokens. */
  cache_write_tokens: number | null;
  error_message: string | null;
  agent_id: string | null;
  /** Provider conversation / chat id (from hooks.activityCorrelation). */
  conversation_id: string | null;
  /** Provider turn / generation id (from hooks.activityCorrelation). */
  generation_id: string | null;
  /** Denormalized model slug from hook envelope attributes. */
  model: string | null;
  /** JSON object of provider envelope attributes (model_id, versions, …). */
  attributes_json: string | null;
}

/** One-minute activity bucket for the last-hour chart. */
export interface ToolCallBucket {
  /** Start of the minute (epoch ms). */
  t: number;
  count: number;
}

export interface ToolCallStats {
  total: number;
  errors: number;
  avg_duration_ms: number | null;
  shell: number;
  mcp: number;
  window_ms: number;
  /** 60 one-minute buckets ending at the current minute. */
  buckets: ToolCallBucket[];
}

export interface GitIntegration {
  id: number;
  platform: 'github' | 'gitlab' | 'github-enterprise' | 'gitlab-self-managed';
  host: string | null; // For self-managed instances
  access_token: string;
  refresh_token: string | null;
  token_type: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface OAuthTokenRow {
  id: number;
  project_id: string;
  server_id: string;
  access_token: string;
  refresh_token: string | null;
  token_type: string | null;
  expires_at: number | null;
  scope: string | null;
  /** SHA-256 of the server url / token endpoint the token may be sent to. */
  server_url_hash: string | null;
  token_endpoint_hash: string | null;
  created_at: number;
  updated_at: number;
}

export interface OAuthFlowStateRow {
  state: string;
  project_id: string;
  server_id: string;
  code_verifier: string;
  redirect_uri: string;
  created_at: number;
}

export type RegistrySourceType = 'github' | 'gitlab' | 'url' | 'claude-marketplace';
export type RegistryStatus = 'pending' | 'installed' | 'failed' | 'disabled';

export interface RegistryRow {
  slug: string;
  type: RegistrySourceType;
  source: string;
  enabled: number;
  status: RegistryStatus;
  last_error: string | null;
  resolved_ref: string | null;
  installed_at: number | null;
  content_sha256: string | null;
  created_at: number;
  updated_at: number;
}

export interface RegistryRecord {
  slug: string;
  type: RegistrySourceType;
  source: string;
  enabled: boolean;
  status: RegistryStatus;
  lastError: string | null;
  resolvedRef: string | null;
  installedAt: number | null;
  contentSha256: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Outcome of the last `capa install` of a project, for `capa status`. */
export interface ProjectInstallState {
  /** Hash of the capabilities file and lockfile as installed. */
  fingerprint: string;
  capaVersion: string;
  installedAt: number;
  /** False when the install stopped part-way. */
  completed: boolean;
  failed: number;
  errors: string[];
  /** Item counts of the merged capabilities (plugin-provided items included). */
  counts: { skills: number; plugins: number; servers: number; hooks: number };
}

export interface ServerSettings {
  version: string;
  server: {
    port: number;
    host: string;
  };
  database: {
    path: string;
  };
  session: {
    timeout_minutes: number;
  };
  token_refresh?: {
    check_interval_seconds?: number;
    refresh_threshold_seconds?: number;
  };
}
