import { resolve } from 'path';
import { CapaDatabase } from '../../../db/database';
import { getDatabasePath, loadSettings } from '../../../shared/config';
import { computeInstallFingerprint } from '../../../shared/install-fingerprint';
import { LockfileBuilder, loadLockfile, resolveLockfileLocation } from '../../../shared/lockfile';
import { resolveProvidersForInstall, validateProvider } from '../../../shared/providers/resolve';
import { BlockedPhraseError } from '../../../shared/skill-security';
import type { Capabilities, CapabilitiesFormat } from '../../../types/capabilities';
import { VERSION } from '../../../version';
import { runTasks, type TaskReporter } from '../../ui';
import type { ConfigureFn, InstallCtx } from './context';
import { buildInstallTasks } from './index';
import { getInstallErrorMode } from './install-error-policy';

export interface ApplyProjectOptions {
  /** Write root for provider files (a wrap shadow, or the project itself). */
  projectPath: string;
  /** The real project: its id, DB row and stored providers. */
  identityPath: string;
  capabilitiesFile: { path: string; format: CapabilitiesFormat };
  /** The file text `capabilities` was parsed from (for `capa status`). */
  capabilitiesText: string;
  capabilities: Capabilities;
  serverUrl: string;
  envFile?: string | boolean;
  flagProvider?: string;
  noCache?: boolean;
  /** `capa upgrade`: drop these lock pins (`true` = all) before resolving. */
  upgrade?: true | string[];
  /** Store the resolved providers as the project's selection (not for wrap). */
  persistProviders?: boolean;
  skipPrerequisites?: boolean;
  skipCredentialOpen?: boolean;
  /** Skip OAuth detection and tool validation. */
  skipConfigure?: boolean;
  /** Run only the checks (plugins, credentials, tools): no provider files, no install state. */
  noProjectWrites?: boolean;
  /** In-process configure (the server); HTTP to `serverUrl` when unset. */
  configure?: ConfigureFn;
  /** The caller's open database (the server's); opened and closed here when unset. */
  db?: CapaDatabase;
  /** Progress sink; the terminal when unset. */
  reporter?: TaskReporter;
}

export interface ApplyProjectResult {
  ctx: InstallCtx;
  /** False when a task threw and stopped the run (see `error`). */
  completed: boolean;
  error?: unknown;
  isWrapInstall: boolean;
}

/**
 * Providers sent to POST /configure for a wrap (shadow) install.
 * Prefer identity authored/stored providers so wrap-with-claude does not
 * reconfigure a cursor identity session — but when the identity project has
 * no providers yet, fall back to the wrap provider so plugin MCP servers
 * still expand for this configure (without persisting that preference).
 */
export function resolveWrapConfigureProviders(opts: {
  authoredProviders: string[];
  storedProviders: string[];
  resolvedProviders: string[];
}): string[] {
  if (opts.authoredProviders.length > 0) {
    return opts.authoredProviders.map((p) => validateProvider(p));
  }
  if (opts.storedProviders.length > 0) {
    return opts.storedProviders;
  }
  return opts.resolvedProviders;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);
}

/**
 * The work half of `capa install`: resolve providers, run the install tasks
 * and record the outcome for `capa status`. No prompts, no process exit and
 * no global CLI flags, so the server can run it for a Web UI save.
 * Throws only when setup fails before any task runs; a task error comes back
 * as `completed: false`.
 */
export async function applyProject(
  projectId: string,
  opts: ApplyProjectOptions,
): Promise<ApplyProjectResult> {
  const { projectPath, identityPath, capabilities, capabilitiesFile } = opts;
  const noCache = !!opts.noCache;
  const settings = await loadSettings();
  const db = opts.db ?? new CapaDatabase(getDatabasePath(settings));
  try {
    const lockfileLocation = resolveLockfileLocation(projectPath, {
      privateRoot: !samePath(identityPath, projectPath),
      config: capabilitiesFile,
    });
    const existingLockfile = await loadLockfile(projectPath, lockfileLocation);
    const lockBuilder = new LockfileBuilder(noCache ? null : existingLockfile);
    if (noCache && existingLockfile?.providerConfig) {
      lockBuilder.setProviderConfig(existingLockfile.providerConfig);
    }
    if (opts.upgrade) lockBuilder.forget(opts.upgrade === true ? undefined : opts.upgrade);

    // Always store the real project path for MCP tool cwd / identity.
    db.upsertProject({ id: projectId, path: identityPath });
    const previousProviders = db.getProjectProviders(projectId);
    const authoredProviders = [...(capabilities.providers ?? [])];
    const resolvedProviders = await resolveProvidersForInstall({
      flagProvider: opts.flagProvider,
      capabilitiesProviders: capabilities.providers,
      db,
      projectId,
    });
    capabilities.providers = resolvedProviders;
    // Wrap installs into a shadow workspace under the real project identity.
    // Do not overwrite the stored provider preference — otherwise
    // `capa wrap claude` would make a later `capa install` target Claude.
    if (opts.persistProviders !== false) {
      db.setProjectProviders(projectId, resolvedProviders);
    }

    // Shadow wrap: local file writes use `resolvedProviders` (e.g. claude-code),
    // but configure must keep the identity project's authored providers so the
    // real repo / live session stay on cursor (or whatever the file says).
    const isWrapInstall = !samePath(identityPath, projectPath);
    const configureProviders = isWrapInstall
      ? resolveWrapConfigureProviders({
          authoredProviders,
          storedProviders: db.getProjectProviders(projectId),
          resolvedProviders,
        })
      : resolvedProviders;

    const installErrorMode = getInstallErrorMode(capabilities);
    const ctx: InstallCtx = {
      projectPath,
      sourceProjectPath: identityPath,
      projectId,
      capabilitiesFile,
      capabilities,
      capabilitiesToUse: capabilities,
      envFile: opts.envFile,
      flagProvider: opts.flagProvider,
      noCache,
      db,
      settings,
      serverStatus: { running: true, url: opts.serverUrl },
      resolvedProviders,
      previousProviders,
      configureProviders,
      configure: opts.configure,
      isWrapInstall,
      noProjectWrites: opts.noProjectWrites,
      lockBuilder,
      lockfileLocation,
      mcpUrl: `${opts.serverUrl}/${projectId}/mcp`,
      resolvedRepos: new Map(),
      added: 0,
      failed: 0,
      skipped: 0,
      warnings: [],
      errors: [],
      failures: [],
      installErrorMode,
    };

    let completed = true;
    let error: unknown;
    try {
      await runTasks(
        buildInstallTasks(capabilities.options?.requiresCommands, {
          skipPrerequisites: opts.skipPrerequisites,
          skipCredentialOpen: opts.skipCredentialOpen,
          skipConfigure: opts.skipConfigure,
          noProjectWrites: opts.noProjectWrites,
        }),
        {
          exitOnError: installErrorMode === 'stop',
          // A blocked phrase stops the install in either error mode.
          isFatal: (err) => err instanceof BlockedPhraseError,
          // A task that crashed in warn mode is a failure, not a clean run.
          onError: (title, err) => {
            ctx.failed++;
            ctx.failures.push(`${title}: ${err instanceof Error ? err.message : String(err)}`);
          },
          reporter: opts.reporter,
        },
        ctx,
      );
    } catch (err: unknown) {
      completed = false;
      error = err;
    }

    if (!isWrapInstall && !opts.noProjectWrites) {
      await recordInstallState(db, projectId, projectPath, opts.capabilitiesText, {
        completed,
        ctx,
        extraError: error === undefined ? undefined : error instanceof Error ? error.message : String(error),
      });
    }
    return { ctx, completed, error, isWrapInstall };
  } finally {
    if (!opts.db) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * Remember what this install installed and how it went, so `capa status`
 * can report the project's state (#332). Never fails the install.
 * `capabilitiesText` is the file as parsed for this install, so an edit made
 * while it ran still shows as out of date.
 */
async function recordInstallState(
  db: CapaDatabase,
  projectId: string,
  projectPath: string,
  capabilitiesText: string,
  outcome: { completed: boolean; ctx: InstallCtx; extraError?: string },
): Promise<void> {
  try {
    const fingerprint = await computeInstallFingerprint(projectPath, capabilitiesText, outcome.ctx.lockfileLocation);
    if (!fingerprint) return;
    const { ctx } = outcome;
    const messages = [...ctx.failures, ...ctx.errors];
    if (outcome.extraError) messages.push(outcome.extraError);
    const caps = ctx.capabilitiesToUse;
    db.setProjectInstallState(projectId, {
      fingerprint,
      capaVersion: VERSION,
      installedAt: Date.now(),
      completed: outcome.completed,
      failed: ctx.failed,
      errors: [...new Set(messages)].slice(0, 20).map(redactUrlSecrets),
      // Merged capabilities, so plugin-provided items count too.
      counts: {
        skills: caps.skills?.length ?? 0,
        plugins: caps.plugins?.length ?? 0,
        servers: caps.servers?.length ?? 0,
        hooks: caps.hooks?.length ?? 0,
      },
    });
  } catch {
    // Status bookkeeping only.
  }
}

/**
 * Stored errors are shown again by `capa status --json` (often in CI logs):
 * drop URL credentials and query strings, which can carry tokens.
 */
export function redactUrlSecrets(message: string): string {
  return message
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1')
    // Up to whitespace, leaving sentence punctuation after the URL alone.
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)\?[^\s#"'<>]*?(?=[.,:;)]?(?:\s|$))/gi, '$1?<redacted>');
}
