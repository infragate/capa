import { describe, expect, it } from 'bun:test';
import type { ApplyResult, ApplyStatus } from '../../../types/api';
import { applyStripView } from '../lib/applyStrip';

function result(fields: Partial<ApplyResult> = {}): ApplyResult {
  return {
    applyId: 'a1',
    ok: true,
    completed: true,
    added: 1,
    failed: 0,
    skipped: 0,
    errors: [],
    warnings: [],
    notices: [],
    needsCredentials: false,
    missingVariables: [],
    oauth2Servers: [],
    finishedAt: 1,
    ...fields,
  };
}

const idle: ApplyStatus = { running: false, queued: false, pending: false };

describe('applyStripView', () => {
  it('shows the current step while an apply runs', () => {
    expect(applyStripView({ ...idle, running: true, task: 'Installing skills' }, null)).toEqual({
      kind: 'running',
      task: 'Installing skills',
      queued: false,
    });
  });

  it('shows a clean apply with its notices', () => {
    const view = applyStripView({ ...idle, last: result({ notices: ['Start a new agent session'] }) }, null);
    expect(view).toEqual({ kind: 'applied', applyId: 'a1', notices: ['Start a new agent session'] });
  });

  it('lists errors and warnings, and flags a stopped apply and missing credentials', () => {
    const view = applyStripView(
      {
        ...idle,
        last: result({
          ok: false,
          completed: false,
          errors: ['Skill "x" failed'],
          warnings: ['Missing variables: TOKEN'],
          needsCredentials: true,
        }),
      },
      null,
    );
    expect(view).toMatchObject({
      kind: 'problems',
      failed: true,
      messages: ['Skill "x" failed', 'Missing variables: TOKEN'],
      needsCredentials: true,
    });
  });

  it('shows the Apply banner over an older result when the file changed since', () => {
    expect(applyStripView({ ...idle, pending: true, last: result() }, null)).toEqual({ kind: 'pending' });
  });

  it('hides a dismissed result', () => {
    expect(applyStripView({ ...idle, last: result() }, 'a1')).toEqual({ kind: 'hidden' });
  });
});
