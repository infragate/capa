import { afterEach, describe, expect, it } from 'bun:test';
import { api, ApiError, CONFIRM_SURFACE_HEADER, setSurfaceConfirmer } from './api';

const originalFetch = globalThis.fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('api: executable-surface confirmation', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setSurfaceConfirmer(null);
  });

  const needsConfirmation = { error: 'x', needsConfirmation: true, fingerprint: 'fp1', surface: 'MCP stdio servers:\n  - a: node a.js' };

  it('asks, then resends the same request with the confirmed fingerprint', async () => {
    const calls: Array<{ body: unknown; confirm: string | null }> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const confirm = new Headers(init.headers).get(CONFIRM_SURFACE_HEADER);
      calls.push({ body: init.body, confirm });
      return confirm ? json(200, { success: true }) : json(409, needsConfirmation);
    }) as typeof fetch;
    let asked = '';
    setSurfaceConfirmer(async (c) => {
      asked = c.surface;
      return true;
    });

    expect(await api.post<{ success: boolean }>('/api/projects/p/capabilities/servers', { id: 'a' })).toEqual({ success: true });
    expect(asked).toContain('node a.js');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ body: calls[0].body, confirm: 'fp1' });
  });

  it('does not save when the user declines', async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return json(409, needsConfirmation);
    }) as unknown as typeof fetch;
    setSurfaceConfirmer(async () => false);
    await expect(api.post('/x', {})).rejects.toBeInstanceOf(ApiError);
    expect(n).toBe(1);
  });

  it('leaves other 409s alone', async () => {
    globalThis.fetch = (async () => json(409, { error: 'skill with id "a" already exists' })) as unknown as typeof fetch;
    let asked = false;
    setSurfaceConfirmer(async () => (asked = true));
    await expect(api.post('/x', {})).rejects.toThrow('already exists');
    expect(asked).toBe(false);
  });
});
