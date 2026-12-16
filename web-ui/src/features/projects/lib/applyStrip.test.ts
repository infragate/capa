import { describe, expect, it } from 'bun:test';
import type { ApplyResult, ApplyStatus } from '../../../types/api';
import { applyStripView } from './applyStrip';

function status(last: Partial<ApplyResult>): ApplyStatus {
  return {
    running: false,
    queued: false,
    pending: false,
    last: {
      applyId: 'a1',
      ok: false,
      completed: true,
      added: 0,
      failed: 1,
      skipped: 0,
      errors: [],
      setup: [],
      warnings: [],
      notices: [],
      needsCredentials: false,
      missingVariables: [],
      oauth2Servers: [],
      finishedAt: 0,
      ...last,
    },
  };
}

describe('applyStripView', () => {
  it('offers Check again, not Retry, when only the project layout is wrong', () => {
    const view = applyStripView(status({ setup: ['capa can’t install into ".claude/skills"'] }), null);
    expect(view).toMatchObject({ kind: 'problems', retry: false, messages: [] });
  });

  it('still offers Check again when stop mode ended the run on a setup problem', () => {
    const view = applyStripView(status({ completed: false, setup: ['blocked'] }), null);
    expect(view).toMatchObject({ kind: 'problems', retry: false });
  });

  it('offers Retry when the run itself failed', () => {
    expect(applyStripView(status({ errors: ['network down'], setup: ['blocked'] }), null)).toMatchObject({ retry: true });
    expect(applyStripView(status({ completed: false }), null)).toMatchObject({ retry: true });
  });
});
