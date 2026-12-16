import { readFileSync } from 'fs';
import { resolve } from 'path';
import { detectCapabilitiesFile, generateProjectId } from '../../shared/paths';
import { parseCapabilitiesFile } from '../../shared/capabilities';
import { ensureServer } from '../utils/server-manager';
import { loadSettings, getDatabasePath } from '../../shared/config';
import { CapaDatabase } from '../../db/database';
import { VERSION } from '../../version';
import {
  resolveProvidersForInstall,
  validateProvider,
} from '../../shared/providers/resolve';
import { LockfileBuilder, loadLockfile, resolveLockfileLocation } from '../../shared/lockfile';
import { computeInstallFingerprint } from '../../shared/install-fingerprint';
import { runTasks, summary, info, warn, error, setFlags, getFlags } from '../ui';
import { buildInstallTasks } from './install-tasks';
import type { InstallCtx, InstallOptions } from './install-tasks';
import { refuseIfWrapWorkspace } from '../utils/wrap/marker';
import { isUnderWrapWorkspacesDir } from '../../shared/workspaces/paths';
import { confirmInstallExecution } from './install-confirm';
import { getInstallErrorMode } from './install-tasks/install-error-policy';
import { needsCapaMcpEntry } from '../../shared/server-tool-exposure';

export type { InstallOptions, GetRepoSnapshotFn } from './install-tasks';

function failExit(message: string, exitProcess: boolean): never {
  console.error(`✗ ${message}`);
  if (exitProcess) process.exit(1);
  throw new Error(message);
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

export async function installCommand(
  envFileOrOptions?: string | boolean | InstallOptions,
): Promise<void> {
  // Backwards compatibility: callers may pass either the legacy `envFile`
  // string/boolean or the new `InstallOptions` object.
  let envFile: string | boolean | undefined;
  let flagProvider: string | undefined;
  let noCache = false;
  let projectPath = process.cwd();
  let identityPath: string | undefined;
  let exitProcess = true;
  let quiet = false;
  let skipPrerequisites = false;
  let skipCredentialOpen = false;
  let passthrough = false;
  let persistProviders = true;
  let dryRun = false;
  let upgrade: true | string[] | undefined;
  if (typeof envFileOrOptions === 'object' && envFileOrOptions !== null) {
    envFile = envFileOrOptions.envFile;
    flagProvider = envFileOrOptions.provider;
    noCache = !!envFileOrOptions.noCache;
    if (envFileOrOptions.projectPath) projectPath = resolve(envFileOrOptions.projectPath);
    identityPath = envFileOrOptions.identityPath
      ? resolve(envFileOrOptions.identityPath)
      : undefined;
    if (envFileOrOptions.exitProcess === false) exitProcess = false;
    quiet = !!envFileOrOptions.quiet;
    skipPrerequisites = !!envFileOrOptions.skipPrerequisites;
    skipCredentialOpen = !!envFileOrOptions.skipCredentialOpen;
    passthrough = !!envFileOrOptions.passthrough;
    if (envFileOrOptions.persistProviders === false) persistProviders = false;
    dryRun = !!envFileOrOptions.dryRun;
    upgrade = envFileOrOptions.upgrade;
  } else {
    envFile = envFileOrOptions;
  }

  if (passthrough) {
    const { passthroughInstall } = await import('../utils/passthrough');
    await passthroughInstall({
      envFile,
      provider: flagProvider,
      noCache,
      projectPath,
      exitProcess,
      dryRun,
    });
    return;
  }

  const prevQuiet = getFlags().quiet;
  if (quiet) setFlags({ quiet: true });
  try {
    await installCommandBody({
      envFile,
      flagProvider,
      noCache,
      projectPath,
      identityPath,
      exitProcess,
      skipPrerequisites,
      skipCredentialOpen,
      persistProviders,
      dryRun,
      upgrade,
      // Only refuse wrap cwd when the caller did not pass an explicit projectPath
      // (wrap itself always passes one).
      refuseWrapCwd:
        typeof envFileOrOptions !== 'object' ||
        envFileOrOptions === null ||
        !envFileOrOptions.projectPath,
    });
  } finally {
    if (quiet) setFlags({ quiet: prevQuiet });
  }
}

async function installCommandBody(opts: {
  envFile: string | boolean | undefined;
  flagProvider: string | undefined;
  noCache: boolean;
  projectPath: string;
  identityPath: string | undefined;
  exitProcess: boolean;
  skipPrerequisites: boolean;
  skipCredentialOpen: boolean;
  persistProviders: boolean;
  refuseWrapCwd: boolean;
  dryRun: boolean;
  upgrade: true | string[] | undefined;
}): Promise<void> {
  const {
    envFile,
    flagProvider,
    noCache,
    exitProcess,
    skipPrerequisites,
    skipCredentialOpen,
    persistProviders,
    refuseWrapCwd,
    dryRun,
    upgrade,
  } = opts;
  const projectPath = opts.projectPath;
  const identityPath = opts.identityPath;
  const idPath = identityPath ?? projectPath;

  if (refuseWrapCwd) {
    if (await refuseIfWrapWorkspace('install')) {
      failExit('Refusing to install inside a wrap workspace.', exitProcess);
    }
  }

  // Never register a shadow workspace path as the project identity (even when
  // wrap itself installs into the workspace with identityPath = real project).
  if (isUnderWrapWorkspacesDir(idPath)) {
    failExit(
      'Refusing to register a wrap workspace path as a project. Use the real project path.',
      exitProcess,
    );
  }

  const capabilitiesFile = await detectCapabilitiesFile(projectPath);
  if (!capabilitiesFile) {
    failExit('No capabilities file found. Run "capa init" first.', exitProcess);
  }

  // The text this install applies, for the status fingerprint.
  const capabilitiesText = readFileSync(capabilitiesFile.path, 'utf8');
  const capabilities = await parseCapabilitiesFile(
    capabilitiesFile.path,
    capabilitiesFile.format,
  );

  const reqCmds = capabilities.options?.requiresCommands;
  const projectId = generateProjectId(idPath);

  try {
    const decision = await confirmInstallExecution({
      projectId,
      capabilities,
      dryRun,
    });
    if (decision === 'dry-run') return;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    failExit(message, exitProcess);
  }

  const serverStatus = await ensureServer(VERSION);

  if (!serverStatus.running || !serverStatus.url) {
    failExit('Failed to start server', exitProcess);
  }

  const startedAt = Date.now();
  const settings = await loadSettings();
  const dbPath = getDatabasePath(settings);
  const db = new CapaDatabase(dbPath);
  const lockfileLocation = resolveLockfileLocation(projectPath, { privateRoot: resolve(idPath) !== resolve(projectPath), config: capabilitiesFile });
  const existingLockfile = await loadLockfile(projectPath, lockfileLocation);
  const lockBuilder = new LockfileBuilder(noCache ? null : existingLockfile);
  if (noCache && existingLockfile?.providerConfig) {
    lockBuilder.setProviderConfig(existingLockfile.providerConfig);
  }
  if (upgrade) lockBuilder.forget(upgrade === true ? undefined : upgrade);
  const mcpUrl = `${serverStatus.url}/${projectId}/mcp`;

  let resolvedProviders: string[];
  let configureProviders: string[];
  let previousProviders: string[];
  let isWrapInstall = false;
  try {
    // Always store the real project path for MCP tool cwd / identity.
    db.upsertProject({ id: projectId, path: idPath });
    previousProviders = db.getProjectProviders(projectId);
    const authoredProviders = [...(capabilities.providers ?? [])];
    resolvedProviders = await resolveProvidersForInstall({
      flagProvider,
      capabilitiesProviders: capabilities.providers,
      db,
      projectId,
    });
    capabilities.providers = resolvedProviders;
    // Wrap installs into a shadow workspace under the real project identity.
    // Do not overwrite the stored provider preference — otherwise
    // `capa wrap claude` would make a later `capa install` target Claude.
    if (persistProviders) {
      db.setProjectProviders(projectId, resolvedProviders);
    }

    // Shadow wrap: local file writes use `resolvedProviders` (e.g. claude-code),
    // but POST /configure must keep the identity project's authored providers
    // so the real repo / live session stay on cursor (or whatever the file says).
    // When the identity project has no providers yet, fall back to the wrap
    // provider so plugin MCP servers still expand for this configure — without
    // persisting that preference (persistProviders is false for wrap).
    isWrapInstall =
      !!identityPath &&
      (process.platform === 'win32'
        ? resolve(identityPath).toLowerCase() !== resolve(projectPath).toLowerCase()
        : resolve(identityPath) !== resolve(projectPath));
    if (isWrapInstall) {
      configureProviders = resolveWrapConfigureProviders({
        authoredProviders,
        storedProviders: db.getProjectProviders(projectId),
        resolvedProviders,
      });
    } else {
      configureProviders = resolvedProviders;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    error(message);
    try {
      db.close();
    } catch {}
    failExit(message, exitProcess);
  }

  const installErrorMode = getInstallErrorMode(capabilities);

  // Hoisted so the catch block can surface ctx.errors accumulated before the throw.
  const initialCtx: InstallCtx = {
    projectPath,
    sourceProjectPath: idPath,
    projectId,
    capabilitiesFile,
    capabilities,
    capabilitiesToUse: capabilities,
    envFile,
    flagProvider,
    noCache,
    db,
    settings,
    serverStatus: { running: true, url: serverStatus.url },
    resolvedProviders,
    previousProviders,
    configureProviders,
    isWrapInstall,
    lockBuilder,
    lockfileLocation,
    mcpUrl,
    resolvedRepos: new Map(),
    added: 0,
    failed: 0,
    skipped: 0,
    warnings: [],
    errors: [],
    failures: [],
    installErrorMode,
  };

  try {
    const ctx = await runTasks(
      buildInstallTasks(reqCmds, { skipPrerequisites, skipCredentialOpen }),
      {
        exitOnError: installErrorMode === 'stop',
        // A task that crashed in warn mode is a failure, not a clean run.
        onError: (title, err) => {
          initialCtx.failed++;
          initialCtx.failures.push(`${title}: ${err instanceof Error ? err.message : String(err)}`);
        },
      },
      initialCtx,
    );

    for (const e of ctx.errors) error(e);
    // The same notice can come from several hook installs (user and activity hooks).
    for (const w of new Set(ctx.warnings)) warn(w);
    // Match register-mcp-server: only surface the endpoint when MCP wiring is active.
    const mcpRegistered = needsCapaMcpEntry(ctx.capabilitiesToUse);
    if (mcpRegistered) {
      info(`MCP Endpoint: ${ctx.mcpUrl}`);
    }
    summary({
      added: ctx.added,
      failed: ctx.failed,
      skipped: ctx.skipped,
      elapsedMs: Date.now() - startedAt,
    });
    if (!isWrapInstall) {
      await recordInstallState(db, projectId, projectPath, capabilitiesText, {
        completed: true,
        ctx,
      });
    }
    // Exit non-zero on accumulated failures only when configured to stop.
    if (installErrorMode === 'stop' && ctx.failed > 0) {
      failExit(`Install completed with ${ctx.failed} failure(s).`, exitProcess);
    }
  } catch (err: unknown) {
    if (!isWrapInstall) {
      await recordInstallState(db, projectId, projectPath, capabilitiesText, {
        completed: false,
        ctx: initialCtx,
        extraError: err instanceof Error ? err.message : String(err),
      });
    }
    for (const e of initialCtx.errors) error(e);
    for (const w of initialCtx.warnings) warn(w);
    summary({
      added: initialCtx.added,
      failed: initialCtx.failed,
      skipped: initialCtx.skipped,
      elapsedMs: Date.now() - startedAt,
    });
    if (err instanceof Error) {
      if (installErrorMode === 'warn') {
        warn(err.message);
        return;
      }
      if (exitProcess) {
        console.error(`✗ ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
    if (installErrorMode === 'stop') {
      throw err;
    }
  } finally {
    try {
      db.close();
    } catch {}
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
