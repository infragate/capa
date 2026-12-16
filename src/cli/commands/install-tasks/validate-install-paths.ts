import type { Task } from '../../ui';
import type { InstallCtx } from './context';
import { blockedInstallRoots } from '../../../shared/install-path-guard';
import { getProvider } from '../../../shared/providers';
import { markSetupFailure, raiseInstallError } from './install-error-policy';

export function validateInstallPathsTask(): Task<InstallCtx> {
  return {
    title: 'Validating install paths',
    task: async (ctx) => {
      // Runs before plugins resolve, so plugin skills can skip blocked roots too.
      const providers = new Set([...ctx.resolvedProviders, ...(ctx.capabilitiesToUse?.providers ?? [])]);
      const blocked = blockedInstallRoots(ctx.projectPath, providers);
      ctx.blockedInstallRoots = new Map(blocked.map((b) => [b.rel, b.message]));
      // One failure per location, not one per file written there.
      for (const { message } of blocked) {
        markSetupFailure(ctx, message);
        raiseInstallError(ctx, message);
      }
    },
  };
}

/** Why this provider's skills folder can't be written, or undefined when it can. */
export function blockedSkillsRoot(ctx: Pick<InstallCtx, 'blockedInstallRoots'>, providerId: string): string | undefined {
  const dir = getProvider(providerId)?.skillsDir;
  return dir ? ctx.blockedInstallRoots?.get(dir.replace(/\\/g, '/')) : undefined;
}
