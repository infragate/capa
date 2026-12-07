import { existsSync, mkdirSync, writeFileSync, chmodSync } from 'fs';
import { spawnSync } from 'child_process';
import { join, relative as relativePath, isAbsolute, resolve as resolvePath, sep as pathSep } from 'path';
import type { CapaDatabase } from '../../../db/database';
import type { Hook } from '../../../types/hooks';
import type { LockfileBuilder } from '../../../shared/lockfile';
import type { AuthenticatedFetch } from '../../../shared/authenticated-fetch';
import type { CachePlatform, GetSnapshotResult } from '../../../shared/cache';
import { getProvider } from '../../../shared/providers';
import { getHookScriptDir } from '../../../shared/config';
import { isSafeHookId } from '../../../shared/hooks-validate';
import { taskLog } from '../../ui';
import { RemoteUrlPolicyError } from '../../../shared/safe-remote-url';
import { HookBodyIntegrityError, resolveHookBody, type ResolvedHookBody } from './resolve-body';
import { applyHookEntryToConfig, buildHookEntry, getHookConfigPath, removeCopyFromPreviousFile, removeManagedHookEntry } from './config-apply';
import { isPathInside } from '../../../shared/paths';
import { assertCapaOwnedInstallPath } from '../../../shared/install-path-guard';
import type { ManagedHookRow } from '../../../db/managed-hooks';
import { isCapaNameTag } from '../../../shared/providers/hook-handlers';
import { readJsonFile } from './json-io';
import { scopeHookForProvider, pickMapping, resolveProviderEventName } from './provider-map';

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export type SnapshotResolver = (
  platform: CachePlatform,
  repoPath: string,
  authFetch: AuthenticatedFetch,
  opts?: { version?: string; ref?: string; pinnedSha?: string; noCache?: boolean },
) => Promise<GetSnapshotResult>;

export interface InstallHooksOptions {
  projectPath: string;
  projectId: string;
  /** Path of the capabilities file (used to resolve `local` source paths). */
  capabilitiesFilePath: string;
  hooks: Hook[];
  providers: string[];
  db: CapaDatabase;
  authFetch: AuthenticatedFetch;
  getRepoSnapshot: SnapshotResolver;
  noCache?: boolean;
  /** When set, hook lockfile entries are recorded for `github`/`gitlab`/`remote` sources. */
  lockBuilder?: LockfileBuilder;
  /**
   * When false, skip writing `managed_hooks` rows (passthrough mode).
   * @default true
   */
  trackManaged?: boolean;
  /**
   * Prefix for provider entry `name` tags. Default `'capa:'`.
   * Pass `''` for passthrough so `capa clean` will not remove these entries.
   */
  nameTagPrefix?: string;
  /** When true, suppress CLI progress lines (server / quiet callers). */
  quiet?: boolean;
}

export interface InstallHooksResult {
  /** Number of (provider, hook) entries successfully installed. */
  installed: number;
  /** Non-fatal warnings collected during install. */
  warnings: string[];
}

/**
 * Top-level orchestrator. See module doc-comment for the contract.
 */
export async function installHooks(opts: InstallHooksOptions): Promise<InstallHooksResult> {
  const { projectPath, projectId, hooks, providers, db } = opts;
  const trackManaged = opts.trackManaged !== false;
  const nameTagPrefix = opts.nameTagPrefix;
  const warnings: string[] = [];
  let installed = 0;
  // Old hook files capa moved entries out of, by path, with their provider.
  const movedFrom = new Map<string, string>();

  if (hooks.length === 0) return { installed, warnings };

  // Step 1: resolve each hook's body once. Bodies are reused across providers.
  const resolvedBodies = new Map<string, ResolvedHookBody>();
  for (const hook of hooks) {
    try {
      const body = await resolveHookBody(hook, opts);
      resolvedBodies.set(hook.id, body);

      if (opts.lockBuilder && hook.source && body.lockEntry) {
        opts.lockBuilder.upsertHook(body.lockEntry);
      }
    } catch (err: unknown) {
      if (err instanceof RemoteUrlPolicyError || err instanceof HookBodyIntegrityError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Hook "${hook.id}": failed to resolve body — ${msg}`);
    }
  }

  // Step 2: figure out the run reference for each command-type hook.
  const hookScriptPaths = new Map<string, string>();
  for (const hook of hooks) {
    const body = resolvedBodies.get(hook.id);
    if (!body) continue;
    if ((hook.type ?? 'command') !== 'command') continue;

    if (!hook.source) {
      hookScriptPaths.set(hook.id, hook.command ?? '');
      continue;
    }

    if (body.localPath) {
      hookScriptPaths.set(hook.id, toPortableHookReference(body.localPath, projectPath));
      continue;
    }

    try {
      const scriptPath = materialiseHookScript({
        projectId,
        hookId: hook.id,
        body: body.text,
      });
      hookScriptPaths.set(hook.id, scriptPath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Hook "${hook.id}": failed to write script — ${msg}`);
    }
  }

  // Rows from earlier installs, to spot a hook whose provider file changed.
  const previousRows = new Map<string, ManagedHookRow>();
  if (trackManaged) {
    for (const row of db.getManagedHooks(projectId)) {
      previousRows.set(`${row.providerId}:${row.hookId}`, row);
    }
  }

  // Step 3: per-provider installation.
  for (const providerId of providers) {
    const provider = getProvider(providerId);
    if (!provider) {
      warnings.push(`Hooks: unknown provider "${providerId}" — skipping`);
      continue;
    }
    if (!provider.hooks) {
      warnings.push(`Hooks: ${provider.displayName} does not support project-level hooks (skipping)`);
      continue;
    }
    // Already runs another active provider's hook file: writing its own copy would double-fire.
    if (provider.hooks.skipWhenActive?.some((id) => providers.includes(id))) continue;
    const installedBefore = installed;
    for (const hook of hooks) {
      const targets = scopeHookForProvider(hook, providerId);
      if (!targets) continue;

      const body = resolvedBodies.get(hook.id);
      if (!body) continue;

      const eventName = resolveProviderEventName(provider.hooks, hook, providerId);
      if (!eventName) {
        warnings.push(
          `Hook "${hook.id}": ${provider.displayName} has no mapping for "${hook.on}" — skipping`,
        );
        continue;
      }
      const mapping = pickMapping(provider.hooks, hook.on, providerId);
      if (!mapping) continue;

      try {
        const runReference = (hook.type ?? 'command') === 'prompt'
          ? (hook.prompt ?? body.text)
          : hookScriptPaths.get(hook.id) || hook.command || '';

        if (!runReference) {
          warnings.push(`Hook "${hook.id}": empty run reference for ${provider.displayName} — skipping`);
          continue;
        }

        const out = buildHookEntry(provider.hooks, {
          hook,
          mapping,
          runReference,
          ...(nameTagPrefix !== undefined ? { nameTagPrefix } : {}),
        });

        const { configPath, locator, disabled } = applyHookEntryToConfig({
          projectPath,
          integration: provider.hooks,
          output: out,
        });

        if (!trackManaged) {
          try {
            removeCopyFromPreviousFile(projectPath, provider.hooks, out);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(`Hook "${hook.id}" → ${provider.displayName}: could not remove the old copy, it may run twice — ${msg}`);
          }
        }

        if (trackManaged) {
          const scriptPath = body.needsMaterialisation
            ? hookScriptPaths.get(hook.id) ?? null
            : null;
          const previous = previousRows.get(`${providerId}:${hook.id}`);
          if (previous && hookFileMoved(previous, configPath, projectPath)) {
            const moveError = moveOutOfOldFile(projectPath, previous, {
              ...previous,
              configPath,
              locator: JSON.stringify(locator),
            });
            if (moveError) {
              const rel = relativePath(projectPath, previous.configPath).split(pathSep).join('/');
              warnings.push(
                `Hook "${hook.id}" → ${provider.displayName}: could not move it out of ${rel}, left it there — ${moveError}`,
              );
              continue;
            }
            movedFrom.set(previous.configPath, providerId);
          }
          db.upsertManagedHook({
            projectId,
            providerId,
            hookId: hook.id,
            configPath,
            locator: JSON.stringify(locator),
            scriptPath,
          });
        }
        if (disabled) {
          const rel = relativePath(projectPath, configPath).split(pathSep).join('/');
          warnings.push(`capa hook ${hook.id} is disabled in ${rel}; capa left it disabled`);
        }
        installed++;
        if (!opts.quiet) {
          taskLog(`  ✓ Installed hook "${hook.id}" → ${provider.displayName} (${eventName})`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Hook "${hook.id}" → ${provider.displayName}: ${msg}`);
      }
    }
    const storage = provider.hooks.storage;
    if (installed > installedBefore && storage.kind !== 'directory' && !storage.local) {
      const configPath = getHookConfigPath(provider.hooks, projectPath);
      if (isTrackedByGit(projectPath, configPath)) {
        const rel = relativePath(projectPath, configPath).split(pathSep).join('/');
        warnings.push(
          `capa wrote machine-specific hook commands to ${rel}, which is tracked by git. Teammates should run capa install instead of relying on the committed copy.`,
        );
      }
    }
  }

  // capa just moved out of a shared file: point at #333 for the user's own
  // hooks still there. Shows once, on the install that does the move.
  for (const [oldPath, providerId] of movedFrom) {
    const n = countUnmanagedHooks(providerId, oldPath);
    if (n === 0) continue;
    const rel = relativePath(projectPath, oldPath).split(pathSep).join('/');
    warnings.push(
      `${rel} still has ${n} hook${n === 1 ? '' : 's'} capa doesn't manage. To bring them into capabilities.yaml, use the bootstrap skill (see https://github.com/infragate/capa/issues/333).`,
    );
  }

  return { installed, warnings };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * True when `row` points at another file inside `projectPath`: the
 * provider's hook file changed (Claude settings.json to settings.local.json,
 * #380). Rows outside the project belong to a wrap shadow or the real
 * project and are never touched from here.
 */
function hookFileMoved(row: ManagedHookRow, configPath: string, projectPath: string): boolean {
  return resolvePath(row.configPath) !== resolvePath(configPath)
    && isPathInside(row.configPath, projectPath);
}

/**
 * The new entry is already written. Remove the old one; if that fails, take
 * the new one back out so the row still matches the disk and the next
 * install retries the move. Returns the error message, or null on success.
 */
function moveOutOfOldFile(projectPath: string, oldRow: ManagedHookRow, newRow: ManagedHookRow): string | null {
  try {
    // The old path isn't the provider's current one, so the install-path
    // check never saw it: refuse to follow a symlink out of the project.
    assertCapaOwnedInstallPath(projectPath, oldRow.configPath);
    removeManagedHookEntry(projectPath, oldRow, { preserveScript: true });
    return null;
  } catch (err: unknown) {
    removeManagedHookEntry(projectPath, newRow, { preserveScript: true });
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Number of hook handlers capa didn't tag in a Claude-shaped hooks map
 * (`{ <Event>: [{ matcher, hooks: [...] }] }`). 0 for any other storage.
 */
function countUnmanagedHooks(providerId: string, configPath: string): number {
  const integration = getProvider(providerId)?.hooks;
  if (integration?.shape !== 'claude' || integration.storage.kind !== 'inline-config') return 0;
  if (integration.storage.format !== 'json') return 0;
  const hooks = readJsonFile(configPath)?.[integration.storage.hooksKey];
  if (!hooks || typeof hooks !== 'object') return 0;
  let count = 0;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const handlers = (group as { hooks?: unknown })?.hooks;
      if (!Array.isArray(handlers)) continue;
      count += handlers.filter((h) => !isCapaNameTag((h as { name?: unknown })?.name)).length;
    }
  }
  return count;
}

/**
 * Whether git tracks `file`. False outside a repo or when git is missing.
 */
function isTrackedByGit(projectPath: string, file: string): boolean {
  const res = spawnSync('git', ['ls-files', '--error-unmatch', '--', file], {
    cwd: projectPath,
    stdio: 'ignore',
    windowsHide: true,
  });
  return res.status === 0;
}

/**
 * Turn the absolute path of a `local` hook script into the reference written
 * into the provider config.
 *
 * Provider hooks run with their working directory at the project root, so a
 * script that lives inside the project is referenced by a project-relative
 * path (forward slashes, `./`-prefixed so it executes as a path rather than a
 * PATH lookup). That keeps the committed config portable — other clones don't
 * inherit the author's absolute, machine-specific path.
 *
 * A script outside the project can't be committed meaningfully, so its
 * absolute path is kept as-is.
 */
function toPortableHookReference(absScriptPath: string, projectPath: string): string {
  const rel = relativePath(projectPath, absScriptPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return absScriptPath;
  }
  return `./${rel.split(pathSep).join('/')}`;
}

/**
 * Write the resolved hook body to `~/.capa/hooks/<projectId>/<hookId>` and
 * chmod +x. Returns the absolute script path.
 */
function materialiseHookScript(input: {
  projectId: string;
  hookId: string;
  body: string;
}): string {
  if (!isSafeHookId(input.hookId)) {
    throw new Error(
      `unsafe hook id "${input.hookId}" — refusing to materialise script`,
    );
  }
  const dir = getHookScriptDir(input.projectId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = join(dir, input.hookId);
  const resolvedFile = resolvePath(file);
  const resolvedDir = resolvePath(dir);
  if (!resolvedFile.startsWith(resolvedDir + pathSep)) {
    throw new Error(`hook script path escapes hook script dir: ${resolvedFile}`);
  }
  writeFileSync(file, input.body, 'utf-8');
  try {
    chmodSync(file, 0o755);
  } catch {
    // chmod is best-effort on platforms that don't support it.
  }
  return file;
}
