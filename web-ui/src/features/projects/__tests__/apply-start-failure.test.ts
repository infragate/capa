import { describe, expect, it } from 'bun:test';
import type { ApplyStatus } from '../../../types/api';
import { withStartFailure } from '../hooks';

const status = (applyId: string, fields: Partial<ApplyStatus> = {}): ApplyStatus =>
  ({ running: false, queued: false, pending: false, last: { applyId, ok: true, completed: true }, ...fields }) as ApplyStatus;

describe('withStartFailure', () => {
  it('records the failure when nothing newer reported', () => {
    const next = withStartFailure(status('a'), 'a', new Error('offline'));
    expect(next.last?.ok).toBe(false);
  });

  it('keeps a newer apply result', () => {
    const newer = status('b');
    expect(withStartFailure(newer, 'a', new Error('offline'))).toBe(newer);
  });

  it('keeps a running or queued apply', () => {
    const running = status('a', { running: true });
    expect(withStartFailure(running, 'a', new Error('offline'))).toBe(running);
  });

  it('shows the later of two overlapping failures', () => {
    const first = withStartFailure(status('a'), 'a', new Error('first'));
    const second = withStartFailure(first, 'a', new Error('second'));
    expect(JSON.stringify(second.last)).toContain('second');
  });

  it('records the failure when there was no status yet', () => {
    expect(withStartFailure(undefined, undefined, new Error('offline')).last?.ok).toBe(false);
  });
});
