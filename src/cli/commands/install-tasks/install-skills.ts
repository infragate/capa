import type { Task } from '../../ui';
import { BlockedPhraseError } from '../../../shared/skill-security';
import type { InstallCtx } from './context';
import { checkGitInstalled, gitOAuthHelpText } from './helpers/git';
import { installOneSkill } from './helpers/install-one-skill';
import { materialInstallProviders } from './helpers/install-providers';
import { indentLines } from './helpers/text';
import { finishInstallBatch, markSetupFailure, raiseInstallError, recordInstallFailure } from './install-error-policy';
import { blockedSkillsRoot } from './validate-install-paths';
import { getProvider } from '../../../shared/providers';

export function installSkillsTask(): Task<InstallCtx> {
  return {
    title: 'Installing skills',
    task: async (ctx, task) => {
      const allProviders = materialInstallProviders(ctx);
      // An agent whose skills folder can't be written was reported once by the
      // validate task; the others still get every skill.
      const blockedProviders = allProviders.filter((p) => blockedSkillsRoot(ctx, p));
      const providers = allProviders.filter((p) => !blockedProviders.includes(p));
      const skills = ctx.capabilitiesToUse.skills ?? [];
      const needsGit = skills.some(
        (skill) => skill.type === 'github' || skill.type === 'gitlab' || skill.type === 'git',
      );
      if (needsGit) {
        const gitInstalled = await checkGitInstalled();
        if (!gitInstalled) {
          const lines = gitOAuthHelpText().split('\n');
          raiseInstallError(
            ctx,
            'Git is not installed on your system.\n\n' +
              lines.map((line) => (line ? `  ${line}` : '')).join('\n'),
          );
          return;
        }
      }
      const totalSkills = skills.length;
      const failedBefore = ctx.failed;
      const sameAsReported: Record<string, string[]> = {};
      /** Skills that failed for an agent capa could write to (counted already). */
      const failedIds = new Set<string>();

      for (let i = 0; i < totalSkills; i++) {
        const skill = skills[i];
        task.output = `[${i + 1}/${totalSkills}] ${skill.id}`;

        if (providers.length === 0) continue;
        let outcome;
        try {
          outcome = await installOneSkill(
            skill,
            ctx.projectPath,
            ctx.projectId,
            providers,
            ctx.db,
            ctx.settings,
            ctx.capabilitiesToUse,
            ctx.capabilitiesFile.path,
            ctx.lockBuilder,
            ctx.noCache,
            ctx.resolvedRepos,
          );
        } catch (err: unknown) {
          if (err instanceof BlockedPhraseError) throw err;
          const message = err instanceof Error ? err.message : String(err);
          // A root problem already reported (e.g. a symlinked skills dir) fails
          // every skill the same way: say it once, not once per skill.
          failedIds.add(skill.id);
          if (ctx.failures?.includes(message)) {
            (sameAsReported[message] ??= []).push(skill.id);
            continue;
          }
          recordInstallFailure(
            ctx,
            `Skill "${skill.id}" failed:\n${indentLines(message, '    ')}`,
          );
          continue;
        }

        if (outcome === 'installed') ctx.added++;
        else if (outcome === 'skipped') ctx.skipped++;
        else {
          failedIds.add(skill.id);
          recordInstallFailure(ctx, `Skill "${skill.id}" failed (see logs above)`);
        }
      }

      for (const ids of Object.values(sameAsReported)) {
        recordInstallFailure(
          ctx,
          `${ids.length} skill(s) not installed because of the problem above: ${ids.join(', ')}`,
        );
        // One line, but each blocked skill still counts as a failed skill.
        ctx.failed += ids.length - 1;
      }

      if (totalSkills > 0 && blockedProviders.length > 0) {
        for (const p of blockedProviders) {
          const line =
            `${totalSkills} skill(s) not installed for ${getProvider(p)?.displayName ?? p} because of the problem above: ` +
            skills.map((s) => s.id).join(', ');
          markSetupFailure(ctx, line);
          recordInstallFailure(ctx, line);
        }
        // Every skill is missing for some agent: count each skill once, on top
        // of the failures already counted (each line above counted one).
        ctx.failed += totalSkills - failedIds.size - blockedProviders.length;
      }

      const failedInTask = ctx.failed - failedBefore;
      finishInstallBatch(
        ctx,
        failedInTask,
        `${failedInTask} of ${totalSkills} skill(s) failed to install. ` +
          `See the errors above for details.`,
      );
      if (failedInTask > 0) {
        task.title = `Installing skills — ${failedInTask} of ${totalSkills} failed`;
        return;
      }
      task.title = `Installed ${totalSkills} skill${totalSkills === 1 ? '' : 's'}`;
    },
  };
}
