import { existsSync, realpathSync } from 'fs';
import { rm } from 'fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { isCapaOwnedInstallPath } from '../../shared/install-path-guard';
import { linkedRealPath, managedOwns } from './install-tasks/helpers/skill-dest';
import { isUnderWrapWorkspacesDir } from '../../shared/workspaces/paths';
import { canonicalizePath, detectCapabilitiesFile } from '../../shared/paths';
import { parseCapabilitiesFile } from '../../shared/capabilities';
import {
  getLockfilePath,
  LockfileBuilder,
  loadLockfile,
  saveLockfile,
} from '../../shared/lockfile';
import type { LockProviderConfigEntry } from '../../types/lockfile';
import { resolveProvidersForClean } from '../../shared/providers/resolve';
import { getAllProviders, getProvider } from '../../shared/providers';
import {
  resolvePreviousSubAgentProviders,
  resolveSubAgentProviders,
} from '../../shared/subagent-providers';
import type { CapaDatabase } from '../../db/database';
import type { Capabilities } from '../../types/capabilities';
import {
  purgeCursorSubAgentMCPEntries,
  unregisterMCPServer,
  unregisterSubAgentMCPServer,
} from '../utils/mcp-client-manager';
import { cleanAgentsFile, removeSubAgentInstructions } from '../utils/agents-file/index';
import { cleanRules } from '../utils/rules-installer';
import { removeInstructionContextConfig } from '../utils/instruction-context-config';
import { cleanHooks } from '../utils/hooks';
import { stopWrapSessionsForProject } from '../utils/wrap/sessions';
import { pruneWorkspacesForProject } from '../utils/wrap/workspace';
import { getProjectPluginDataDir } from '../../shared/plugin-paths';
import { isSafeCapabilityId } from '../../shared/safe-id';

export interface CleanProjectOptions {
  projectPath: string;
  projectId: string;
  db: CapaDatabase;
  /** When omitted, capabilities are loaded from the project path if present. */
  capabilities?: Capabilities;
}

export interface CleanProjectResult {
  warnings: string[];
  wrapSessionsStopped: number;
  workspacesPruned: number;
  managedFilesRemoved: number;
  skillDirsRemoved: number;
}

/**
 * When capabilities.yaml omits `providers:` and the DB row is already gone,
 * still sweep every provider that owns on-disk agent/rule artifacts so clean
 * can remove leftover files from a previous install.
 */
function providersForOnDiskCleanup(resolved: string[]): string[] {
  if (resolved.length > 0) return resolved;
  return getAllProviders()
    .filter((p) => p.subagents || p.rules || p.instructions || p.mcp || p.skillsDir)
    .map((p) => p.id);
}

/**
 * Remove skill install directories declared in capabilities for each active
 * provider (e.g. `.cursor/skills/<id>`). Mirrors sub-agent cleanup: covers
 * orphaned dirs when install wrote files but never recorded managed_files.
 */
async function cleanSkillInstallDirs(
  projectPath: string,
  providers: string[],
  skillIds: string[],
  localSources: string[],
  warnings: string[],
  managedFiles: string[],
): Promise<number> {
  let removed = 0;
  if (skillIds.length === 0 || providers.length === 0) return removed;

  const skippedProviderRoots = new Set<string>();

  for (const providerId of providers) {
    const provider = getProvider(providerId);
    if (!provider?.skillsDir) continue;

    const skillsRoot = join(projectPath, provider.skillsDir);
    if (!isCapaOwnedInstallPath(projectPath, skillsRoot)) {
      if (!skippedProviderRoots.has(skillsRoot)) {
        skippedProviderRoots.add(skillsRoot);
        warnings.push(
          `Skipped skill cleanup under ${provider.skillsDir}: capa can't write there ` +
            `(a link that leaves the project, points nowhere, or goes into .git).`,
        );
      }
      continue;
    }

    for (const skillId of skillIds) {
      const skillDir = join(skillsRoot, skillId);
      if (!existsSync(skillDir)) continue;
      if (!isCapaOwnedInstallPath(projectPath, skillDir)) continue;
      // A provider whose skills dir is the project's own `skills/` (OpenClaw)
      // would otherwise point at a `type: local` skill's committed source.
      if (overlapsAny(skillDir, localSources)) continue;
      // Through a folder link the skill sits in a folder others share (e.g.
      // the project's own skills/): delete only what capa recorded writing.
      if (!ownedIfLinked(projectPath, skillDir, managedFiles)) continue;
      try {
        await rm(skillDir, { recursive: true, force: true });
        removed++;
      } catch (err) {
        warnings.push(
          `Failed to remove skill directory ${skillDir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  return removed;
}

/** False when `dir` is reached through a folder link capa didn't record writing through (see managedOwns). */
function ownedIfLinked(projectPath: string, dir: string, managedFiles: string[]): boolean {
  try {
    if (linkedRealPath(projectPath, dir) === null) return true;
  } catch {
    return false;
  }
  return managedOwns(projectPath, dir, managedFiles);
}

/** True when `dir` is, contains, or sits inside one of `paths`. */
function overlapsAny(dir: string, paths: string[]): boolean {
  // Compare real locations too, so a source declared through a symlinked
  // folder (vendor/foo with vendor -> skills) still matches skills/foo.
  const forms = (p: string) => {
    const lexical = resolve(p);
    try {
      return [lexical, realpathSync(lexical)];
    } catch {
      return [lexical];
    }
  };
  // `..source` is a child named "..source", not the parent directory.
  const inside = (rel: string) =>
    rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  const dirForms = forms(dir);
  return paths.some((p) =>
    forms(p).some((b) =>
      dirForms.some((a) => inside(relative(a, b)) || inside(relative(b, a))),
    ),
  );
}

/** Managed artifacts recorded under the real project tree (not wrap shadow paths). */
function managedFilesOnRealProject(
  projectPath: string,
  managedFiles: string[],
): string[] {
  const root = resolve(projectPath);
  return managedFiles.filter((filePath) => {
    const abs = resolve(filePath);
    if (isUnderWrapWorkspacesDir(abs)) return false;
    // `relative` instead of a `/` prefix check: Windows paths use `\`.
    const rel = relative(root, abs);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

/**
 * Tear down capa-managed state for a project: stop wrap sessions, remove
 * managed artifacts / MCP wiring, prune wrap workspaces, delete DB rows.
 * Does not delete capabilities.yaml / capabilities.json.
 */
export async function cleanProject(opts: CleanProjectOptions): Promise<CleanProjectResult> {
  const projectPath = resolve(opts.projectPath);
  const { projectId, db } = opts;
  const warnings: string[] = [];

  const wrapSessionsStopped = await stopWrapSessionsForProject(projectPath);

  let capabilities = opts.capabilities;
  if (!capabilities) {
    const capabilitiesFile = await detectCapabilitiesFile(projectPath);
    if (capabilitiesFile) {
      try {
        capabilities = await parseCapabilitiesFile(
          capabilitiesFile.path,
          capabilitiesFile.format,
        );
      } catch (err) {
        warnings.push(
          `Failed to parse capabilities file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const resolvedProviders: string[] = resolveProvidersForClean({
    capabilitiesProviders: capabilities?.providers,
    db,
    projectId,
  });
  const storedProviders = db.getProjectProviders(projectId);
  const providers = providersForOnDiskCleanup(resolvedProviders);

  const managedFiles = db.getManagedFiles(projectId);
  const realManagedFiles = managedFilesOnRealProject(projectPath, managedFiles);
  const wrapOnlyManagedArtifacts =
    managedFiles.length > 0 && realManagedFiles.length === 0;

  const skillIds = (capabilities?.skills ?? []).map((s) => s.id).filter(isSafeCapabilityId);
  const localSkillSources = (capabilities?.skills ?? [])
    .filter((s) => s.type === 'local' && typeof s.def?.path === 'string')
    .map((s) => resolve(projectPath, s.def.path as string));
  // Deleting skill dirs is destructive. With no providers on record (e.g.
  // after a passthrough install), only sweep providers whose skills dir is
  // their own dot directory (`.claude/skills`); the every-provider fallback
  // also included OpenClaw, whose skills dir is the project's `skills/` (#324).
  const skillProviders =
    resolvedProviders.length > 0
      ? resolvedProviders
      : providers.filter((id) => getProvider(id)?.skillsDir?.startsWith('.'));
  const skillDirsRemoved = wrapOnlyManagedArtifacts
    ? 0
    : await cleanSkillInstallDirs(
        projectPath,
        skillProviders,
        skillIds,
        localSkillSources,
        warnings,
        managedFiles,
      );

  let managedFilesRemoved = 0;
  for (const filePath of managedFiles) {
    // A recorded path that is now (or holds) a type: local source stays; only
    // its stale record is dropped.
    if (overlapsAny(filePath, localSkillSources)) {
      warnings.push(`Kept ${filePath}: it is a local skill source declared in the capabilities file.`);
    } else if (
      existsSync(filePath) &&
      managedFilesOnRealProject(projectPath, [filePath]).length > 0 &&
      !ownedIfLinked(projectPath, filePath, managedFiles)
    ) {
      warnings.push(`Kept ${filePath}: a folder link now points somewhere capa didn't write.`);
    } else if (existsSync(filePath)) {
      try {
        await rm(filePath, { recursive: true, force: true });
        managedFilesRemoved++;
      } catch (err) {
        warnings.push(`Failed to remove ${filePath}: ${err}`);
      }
    }
    db.removeManagedFile(projectId, filePath);
  }

  if (providers.length > 0 && !wrapOnlyManagedArtifacts) {
    try {
      cleanAgentsFile(projectPath, providers);
    } catch (err) {
      warnings.push(
        `Failed to clean agent instructions: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const ruleIds = (capabilities?.rules ?? []).map((r) => r.id);
      cleanRules(projectPath, providers, ruleIds, {
        trackedInstructionTargets: db.getManagedInstructionTargets(projectId),
        rules: capabilities?.rules,
      });
    } catch (err) {
      warnings.push(
        `Failed to clean rules: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!wrapOnlyManagedArtifacts && db.getManagedHooks(projectId).length > 0) {
    const { warnings: hookWarnings } = cleanHooks(projectPath, projectId, db);
    warnings.push(...hookWarnings);
  } else if (wrapOnlyManagedArtifacts && db.getManagedHooks(projectId).length > 0) {
    db.clearManagedHooks(projectId);
  }

  let unreleasedProviderConfig: LockProviderConfigEntry[] = [];
  if (!wrapOnlyManagedArtifacts) {
    try {
      const lockfile = await loadLockfile(projectPath);
      if (lockfile?.providerConfig?.length) {
        const result = removeInstructionContextConfig(projectPath, lockfile.providerConfig);
        warnings.push(...result.warnings);
        unreleasedProviderConfig = result.owned;
      }
    } catch (err) {
      warnings.push(
        `Failed to remove capa instruction settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const lockfilePath = getLockfilePath(projectPath);
  if (unreleasedProviderConfig.length > 0) {
    // Keep only the ownership records that couldn't be released, so a later
    // `capa clean` can retry once the settings file is fixed.
    try {
      const builder = new LockfileBuilder(null);
      builder.setProviderConfig(unreleasedProviderConfig);
      await saveLockfile(projectPath, builder.build());
      warnings.push(
        `Kept ${lockfilePath} with capa-owned provider settings that couldn't be removed; ` +
          `fix the files above and run capa clean again.`,
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to update lockfile ${lockfilePath}: ${message}`);
    }
  } else if (existsSync(lockfilePath)) {
    try {
      await rm(lockfilePath, { force: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to remove lockfile ${lockfilePath}: ${message}`);
    }
  }

  // Sub-agent files live under provider dirs (e.g. `.cursor/agents`) and are
  // not tracked as managed_files. Remove by id from the DB *and* from the
  // capabilities file so a clean still works when the DB row was already wiped
  // or capabilities.yaml omits `providers:`.
  const installedAgents = db.getSubAgents(projectId);
  const installedAgentsById = new Map(
    installedAgents.map((agent) => [agent.agent_id, agent]),
  );
  const installPath = canonicalizePath(projectPath);
  const configuredAgentsById = new Map(
    (capabilities?.subagents ?? []).map((agent) => [agent.id, agent]),
  );
  const agentIds = new Set<string>([
    ...installedAgentsById.keys(),
    ...configuredAgentsById.keys(),
  ]);

  if (providers.length > 0 && agentIds.size > 0 && !wrapOnlyManagedArtifacts) {
    try {
      await purgeCursorSubAgentMCPEntries(projectPath, projectId);
    } catch (err) {
      warnings.push(
        `Failed to purge stale sub-agent MCP entries: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    for (const agentId of agentIds) {
      try {
        const installedAgent = installedAgentsById.get(agentId);
        const configuredAgent = configuredAgentsById.get(agentId);
        const agentProviders = installedAgent
          ? resolvePreviousSubAgentProviders({
              installedAgent,
              installPath,
              activeProviders: providers,
              previousProjectProviders: storedProviders,
              isWrapInstall: false,
            })
          : configuredAgent
            ? resolveSubAgentProviders(configuredAgent, providers).supported
            : providers;
        if (agentProviders.length === 0) continue;
        await unregisterSubAgentMCPServer(
          projectPath,
          agentId,
          agentProviders,
          projectId,
        );
        removeSubAgentInstructions(projectPath, agentId, agentProviders);
      } catch (err) {
        warnings.push(
          `Failed to unregister sub-agent ${agentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  if (providers.length > 0 && !wrapOnlyManagedArtifacts) {
    try {
      await unregisterMCPServer(projectPath, projectId, providers);
    } catch (err) {
      warnings.push(
        `Failed to unregister MCP server: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const workspacesPruned = await pruneWorkspacesForProject(projectPath);

  // Plugin `${PLUGIN_DATA}` dirs can hold tokens; don't let them outlive the project.
  if (projectId) {
    try {
      await rm(getProjectPluginDataDir(projectId), { recursive: true, force: true });
    } catch (err) {
      warnings.push(
        `Failed to remove plugin data: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  db.deleteProject(projectId);

  return {
    warnings,
    wrapSessionsStopped,
    workspacesPruned,
    managedFilesRemoved,
    skillDirsRemoved,
  };
}
