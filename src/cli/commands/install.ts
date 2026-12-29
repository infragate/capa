import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { detectCapabilitiesFile, generateProjectId } from '../../shared/paths';
import { parseCapabilitiesFile } from '../../shared/capabilities';
import { getDatabasePath, loadSettings } from '../../shared/config';
import { CapaDatabase } from '../../db/database';
import { ensureServer } from '../utils/server-manager';
import { VERSION } from '../../version';
import { withProjectLock } from '../../shared/project-lock';
import { BlockedPhraseError, reportBlockedPhrase } from '../../shared/skill-security';
import { summary, info, warn, error, setFlags, getFlags } from '../ui';
import type { InstallOptions } from './install-tasks';
import { applyProject, type ApplyProjectResult } from './install-tasks/apply';
import { refuseIfWrapWorkspace } from '../utils/wrap/marker';
import { isUnderWrapWorkspacesDir } from '../../shared/workspaces/paths';
import { confirmInstallExecution } from './install-confirm';
import { needsCapaMcpEntry } from '../../shared/server-tool-exposure';

export type { InstallOptions, GetRepoSnapshotFn } from './install-tasks';

function failExit(message: string, exitProcess: boolean): never {
  console.error(`✗ ${message}`);
  if (exitProcess) process.exit(1);
  throw new Error(message);
}

export { resolveWrapConfigureProviders, redactUrlSecrets } from './install-tasks/apply';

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
  let lockWaitMs = 60_000;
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
    if (envFileOrOptions.lockWaitMs !== undefined) lockWaitMs = envFileOrOptions.lockWaitMs;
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
      lockWaitMs,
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
  lockWaitMs: number;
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

  const projectId = generateProjectId(idPath);

  try {
    // Opening the database carries over approvals from older versions, which
    // the confirmation below reads.
    const dbPath = getDatabasePath(await loadSettings());
    if (existsSync(dbPath)) new CapaDatabase(dbPath).close();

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
  let result: ApplyProjectResult;
  try {
    result = await withProjectLock(
      projectId,
      'cli',
      () =>
        applyProject(projectId, {
          projectPath,
          identityPath: idPath,
          capabilitiesFile,
          capabilitiesText,
          capabilities,
          serverUrl: serverStatus.url!,
          envFile,
          flagProvider,
          noCache,
          upgrade,
          persistProviders,
          skipPrerequisites,
          skipCredentialOpen,
        }),
      {
        waitMs: opts.lockWaitMs,
        onWait: (holder) =>
          info(
            holder === 'server'
              ? 'Waiting for the capa Web UI to finish applying changes to this project…'
              : 'Waiting for another capa install of this project to finish…',
          ),
      },
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    error(message);
    failExit(message, exitProcess);
  }

  const { ctx } = result;
  // Failures (also task crashes) live in ctx.failures; stop mode copies them into ctx.errors.
  const failureLines = new Set([...(ctx.failures ?? []), ...ctx.errors]);
  // A run that stopped reports its error below; don't print it twice.
  if (result.error instanceof Error) failureLines.delete(result.error.message);
  for (const e of failureLines) error(e);
  // The same notice can come from several hook installs (user and activity hooks).
  for (const w of new Set(ctx.warnings)) warn(w);
  if (result.completed && needsCapaMcpEntry(ctx.capabilitiesToUse)) {
    // Match register-mcp-server: only surface the endpoint when MCP wiring is active.
    info(`MCP Endpoint: ${ctx.mcpUrl}`);
  }
  summary({
    added: ctx.added,
    failed: ctx.failed,
    skipped: ctx.skipped,
    elapsedMs: Date.now() - startedAt,
  });

  if (result.completed) {
    // Exit non-zero on accumulated failures only when configured to stop.
    if (ctx.installErrorMode === 'stop' && ctx.failed > 0) {
      failExit(`Install completed with ${ctx.failed} failure(s).`, exitProcess);
    }
    return;
  }

  const err = result.error;
  if (err instanceof BlockedPhraseError) {
    reportBlockedPhrase(err);
    if (exitProcess) process.exit(1);
    throw err;
  }
  if (err instanceof Error) {
    if (ctx.installErrorMode === 'warn') {
      warn(err.message);
      return;
    }
    if (exitProcess) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  if (ctx.installErrorMode === 'stop') {
    throw err;
  }
}
