import { info, isYes, prompt } from '../ui';
import type { Capabilities } from '../../types/capabilities';
import {
  approveSurface,
  collectExecutableSurface,
  formatExecutableSurface,
  isSurfaceEmpty,
  pendingSurface,
} from '../../shared/executable-surface';

/**
 * Show and confirm only the commands this project hasn't approved before.
 * Each command is asked about once; unchanged or removed ones never prompt.
 */
export async function confirmInstallExecution(opts: {
  projectId: string;
  capabilities: Capabilities;
  dryRun?: boolean;
}): Promise<'proceed' | 'dry-run'> {
  const surface = collectExecutableSurface(opts.capabilities);

  if (opts.dryRun) {
    info('Executable surface for this install:');
    for (const line of formatExecutableSurface(surface).split('\n')) {
      info(line);
      console.log(line);
    }
    info('Dry run — no changes were made.');
    return 'dry-run';
  }

  const pending = pendingSurface(opts.projectId, surface);
  if (isSurfaceEmpty(pending)) {
    approveSurface(opts.projectId, surface);
    return 'proceed';
  }

  info('New commands this install will run, and secrets it will read:');
  for (const line of formatExecutableSurface(pending).split('\n')) {
    info(line);
  }

  if (isYes()) {
    approveSurface(opts.projectId, surface);
    return 'proceed';
  }

  let ok: boolean;
  try {
    ok = await prompt.confirm(
      'Proceed with capa install? This will run the commands and use the secrets above.',
      true,
    );
  } catch {
    throw new Error(
      'capa install requires confirmation of the executable surface. Re-run with --yes in non-interactive / CI environments.',
    );
  }
  if (!ok) {
    throw new Error('Install cancelled.');
  }
  approveSurface(opts.projectId, surface);
  return 'proceed';
}
