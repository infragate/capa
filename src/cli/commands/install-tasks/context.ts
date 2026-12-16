import type { Capabilities, CapabilitiesFormat } from '../../../types/capabilities';
import type { CapaDatabase } from '../../../db/database';
import type { loadSettings } from '../../../shared/config';
import type { LockfileBuilder, LockfileLocation } from '../../../shared/lockfile';
import type { LockProviderConfigEntry } from '../../../types/lockfile';
import type { GetSnapshotResult, CachePlatform } from '../../../shared/cache';
import type { AuthenticatedFetch } from '../../../shared/authenticated-fetch';
import type { InstallErrorMode } from './install-error-policy';

export type SkillInstallOutcome = 'installed' | 'skipped' | 'failed';

/**
 * OAuth detection and tool validation for the project (POST /configure).
 * The CLI calls the server over HTTP; the server passes runProjectConfigure.
 */
export type ConfigureFn = (
  capabilities: Capabilities,
  onProgress: (event: Record<string, unknown>) => void,
) => Promise<Record<string, unknown>>;

export interface InstallCtx {
  projectPath: string;
  sourceProjectPath?: string;
  projectId: string;
  capabilitiesFile: { path: string; format: CapabilitiesFormat };
  capabilities: Capabilities;
  capabilitiesToUse: Capabilities;
  envFile?: string | boolean;
  flagProvider?: string;
  noCache: boolean;
  db: CapaDatabase;
  settings: Awaited<ReturnType<typeof loadSettings>>;
  serverStatus: { running: boolean; url: string };
  resolvedProviders: string[];
  /** Provider selection stored before this install updates project ownership. */
  previousProviders: string[];
  /**
   * Providers sent to POST /configure (identity / real project session).
   * For wrap installs this stays the authored capabilities.providers list so
   * the shadow provider (e.g. claude-code) never mutates the real project's
   * in-memory provider set or triggers server-side writes for that provider.
   */
  configureProviders: string[];
  /**
   * True when writing into a wrap shadow workspace under a different identity
   * path. Wrap installs materialize only the wrap provider under the shadow;
   * prune/cleanup is scoped to that provider and shadow paths so shared
   * identity state on the real project is never touched.
   */
  isWrapInstall: boolean;
  /** Check plugins, credentials and tools, but write no provider files (a wrap-only project). */
  noProjectWrites?: boolean;
  lockBuilder: LockfileBuilder;
  lockfileLocation?: LockfileLocation;
  configureResult?: Record<string, unknown>;
  /** Configure implementation; the HTTP client for the running server when unset. */
  configure?: ConfigureFn;
  mcpUrl: string;
  /** Providers (display names) whose MCP config this install wrote or changed. */
  mcpConfigChanged?: string[];
  ruleBodies?: Map<string, string>;
  /** capa-owned provider settings before this install changed them (rollback on lockfile failure). */
  providerConfigBefore?: LockProviderConfigEntry[];
  resolvedRepos: Map<string, GetSnapshotResult>;
  added: number;
  failed: number;
  skipped: number;
  warnings: string[];
  errors: string[];
  /**
   * Provider install paths (project-relative, `/`-separated) capa can't write,
   * with why. Reported once by the validate task; writers skip them.
   */
  blockedInstallRoots?: Map<string, string>;
  /**
   * Failures caused by the project's layout (a blocked install folder), not
   * by this run: running again won't fix them. Also in `failures`.
   */
  setupFailures?: string[];
  /** Message of every recorded failure, in either error mode (for `capa status`). */
  failures: string[];
  /** warn (default): continue on operational errors; stop: exit non-zero. */
  installErrorMode: InstallErrorMode;
}

export interface InstallOptions {
  /** Path to a .env file (or boolean true to use ./.env). Mirrors the existing API. */
  envFile?: string | boolean;
  /** Install for a single provider (overrides capabilities file and stored selection). */
  provider?: string;
  /** When true, ignore lockfile + on-disk cache and re-resolve every remote source. */
  noCache?: boolean;
  /** Write root for provider configs (default: process.cwd()). */
  projectPath?: string;
  /**
   * Path used for generateProjectId + db.upsertProject path (default: projectPath).
   * Wrap uses the real project here while writing into a shadow workspace.
   */
  identityPath?: string;
  /**
   * When false, throw on failure instead of process.exit (for wrap live re-apply).
   * Default true.
   */
  exitProcess?: boolean;
  /**
   * Suppress install UI output (for wrap capabilities live re-apply).
   * Default false.
   */
  quiet?: boolean;
  /**
   * Skip `requiresCommands` PATH checks (wrap live re-apply — already verified
   * at session start; re-running `where`/`which` flashes console windows on Windows).
   */
  skipPrerequisites?: boolean;
  /**
   * Skip auto-opening the credential setup browser (wrap live re-apply).
   * Warnings about missing credentials are still recorded.
   */
  skipCredentialOpen?: boolean;
  /**
   * Write provider-native files from the capabilities file without starting
   * the capa server or registering a capa MCP proxy entry.
   */
  passthrough?: boolean;
  /**
   * When false, resolve providers for this install run but do not overwrite
   * `db.setProjectProviders` for the project identity. Wrap uses this so
   * `capa wrap claude` does not change what a later `capa install` targets.
   * Default true.
   */
  persistProviders?: boolean;
  /**
   * Print the executable surface (stdio MCP, hooks, formatters, plugins)
   * and exit without starting the server, writing hooks, or mutating the lock.
   */
  dryRun?: boolean;
  /**
   * `capa upgrade`: drop the lock pins for these ids (`true` = every pin)
   * before resolving, so floating requests move to the newest allowed version.
   * Unlike `noCache`, the on-disk cache is kept.
   */
  upgrade?: true | string[];
  /**
   * How long to wait for another apply of this project (the Web UI, another
   * install) before giving up. Default 60 s; wrap live re-apply waits longer
   * so a slow UI apply never leaves the shadow stale.
   */
  lockWaitMs?: number;
}

export type GetRepoSnapshotFn = (
  platform: CachePlatform,
  repoPath: string,
  authFetch: AuthenticatedFetch,
  opts?: { version?: string; ref?: string; pinnedSha?: string; noCache?: boolean; repoUrl?: string }
) => Promise<GetSnapshotResult>
