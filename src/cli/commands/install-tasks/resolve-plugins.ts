import { rmSync } from 'fs';
import type { Task } from '../../ui';
import { createAuthenticatedFetch } from '../../../shared/authenticated-fetch';
import { BlockedPhraseError } from '../../../shared/skill-security';
import { resolvePlugins } from '../plugin-install';
import type { InstallCtx } from './context';
import { getRepoSnapshot } from './helpers/repo-snapshot';
import {
  collectPluginSkillWarnings,
  collectUnreferencedPluginServerWarnings,
} from './helpers/tool-warnings';
import { finishInstallBatch, markSetupFailure, raiseInstallError, recordInstallFailure } from './install-error-policy';
import { blockedSkillsRoot } from './validate-install-paths';

/**
 * Report what resolvePlugins returned. A plugin that failed to resolve is an
 * install failure, so `capa status` and `--strict` see it, and is reported
 * once, not also as a warning. Returns false when every declared plugin
 * failed: the install has failed. Otherwise the plugins that resolved still
 * install (isolation).
 */
export function reportPluginResults(
  ctx: InstallCtx,
  {
    warnings,
    failures,
    skillFailures,
  }: { warnings: string[]; failures: string[]; skillFailures?: { messages: string[]; count: number; setup?: string[] } },
): boolean {
  // `failures` are also in `warnings`; match them exactly, never by wording.
  const failed = new Set(failures);
  ctx.warnings.push(...warnings.filter((w) => !failed.has(w)));
  const declared = ctx.capabilities.plugins?.length ?? 0;
  const resolved = ctx.capabilitiesToUse.resolvedPlugins?.length ?? 0;
  if (declared > 0 && resolved === 0 && failures.length > 0) {
    raiseInstallError(ctx, failures.join('\n'));
    return false;
  }
  for (const failure of failures) recordInstallFailure(ctx, failure);
  if (skillFailures && skillFailures.count > 0) {
    for (const message of skillFailures.setup ?? []) markSetupFailure(ctx, message);
    for (const message of skillFailures.messages) {
      // A cause already reported (a blocked folder, the same core skill failure) is said once.
      if (ctx.failures?.includes(message)) ctx.failed++;
      else recordInstallFailure(ctx, message);
    }
    // A grouped line stands for several skills: count each failed skill install.
    ctx.failed += skillFailures.count - skillFailures.messages.length;
    // Like core skills: stop mode ends the install here.
    finishInstallBatch(
      ctx,
      skillFailures.count,
      `${skillFailures.count} plugin skill(s) failed to install. See the errors above for details.`,
    );
  }
  return true;
}

export function resolvePluginsTask(): Task<InstallCtx> {
  return {
    title: 'Resolving plugins',
    task: async (ctx) => {
      const authFetch = createAuthenticatedFetch(ctx.db);
      let result: Awaited<ReturnType<typeof resolvePlugins>>;
      try {
        result = await resolvePlugins(
          ctx.capabilities,
          ctx.projectPath,
          ctx.projectId,
          authFetch,
          ctx.db,
          (platform, repoPath, auth, opts) => getRepoSnapshot(platform, repoPath, auth, opts),
          ctx.capabilitiesFile.path,
          ctx.lockBuilder,
          {
            noCache: ctx.noCache,
            materializeProjectSkills: !ctx.noProjectWrites,
            blockedSkillProviders: new Set(
              (ctx.capabilitiesToUse.providers ?? ctx.resolvedProviders).filter((p) => blockedSkillsRoot(ctx, p)),
            ),
          },
        );
      } catch (err: any) {
        if (err instanceof BlockedPhraseError) throw err;
        raiseInstallError(ctx, `Plugin resolution failed: ${err.message}`);
        return;
      }
      ctx.capabilitiesToUse = result.mergedCapabilities;
      for (const dir of result.tempDirsToCleanup) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
      // Outside the try: a stop-mode throw here must not be re-reported as "Plugin resolution failed".
      if (!reportPluginResults(ctx, result)) return;
      ctx.warnings.push(...collectPluginSkillWarnings(ctx.capabilitiesToUse));
      ctx.warnings.push(...collectUnreferencedPluginServerWarnings(ctx.capabilitiesToUse));
      const providers = ctx.capabilitiesToUse.providers ?? ctx.resolvedProviders;
      ctx.capabilitiesToUse.providers = providers;
    },
  };
}
