import type { ApplyStatus } from '../../../types/api';

export type ApplyStripView =
  | { kind: 'hidden' }
  | { kind: 'running'; task?: string; queued: boolean }
  | { kind: 'applied'; applyId: string; notices: string[] }
  | {
      kind: 'problems';
      applyId: string;
      failed: boolean;
      messages: string[];
      /** Project layout problems, shown apart; running again won't fix them. */
      setup: string[];
      /** Offer Retry: something in this run failed, not only the project's layout. */
      retry: boolean;
      notices: string[];
      needsCredentials: boolean;
    }
  | { kind: 'pending' };

/** What the project page shows about applying saved capabilities (#375). */
export function applyStripView(
  status: ApplyStatus | undefined,
  dismissedApplyId: string | null,
): ApplyStripView {
  if (!status) return { kind: 'hidden' };
  if (status.running || status.queued) {
    return { kind: 'running', task: status.task, queued: status.queued };
  }
  // Changed since the last apply (e.g. edited on disk): newer than any result.
  if (status.pending) return { kind: 'pending' };
  const last = status.last;
  if (last && last.applyId !== dismissedApplyId) {
    const messages = [...last.errors, ...last.warnings];
    const setup = last.setup ?? [];
    if (last.ok && messages.length === 0 && setup.length === 0) {
      return { kind: 'applied', applyId: last.applyId, notices: last.notices };
    }
    return {
      kind: 'problems',
      applyId: last.applyId,
      failed: !last.completed,
      messages,
      setup,
      // A run stopped by the project's layout alone can't be fixed by running again.
      retry: last.errors.length > 0 || (!last.completed && setup.length === 0),
      notices: last.notices,
      needsCredentials: last.needsCredentials,
    };
  }
  return { kind: 'hidden' };
}
