import { describe, it, expect } from 'bun:test';
import { handleMcpHttp } from '../mcp-http-routes';
import { logger } from '../../shared/logger';

function deps(handleMessage: (m: any) => any) {
  return {
    mcpServers: new Map([['p1', { handleMessage } as any]]),
    serverHost: '127.0.0.1',
    serverPort: 5912,
    logger,
  } as any;
}

const post = (body: unknown) =>
  new Request('http://127.0.0.1:5912/p1/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('handleMcpHttp', () => {
  it('answers a notification with 202 and no body (#390)', async () => {
    const res = await handleMcpHttp(deps(() => null), post({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'p1');
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('answers a request with 200 and the JSON-RPC response', async () => {
    const reply = { jsonrpc: '2.0', id: 1, result: {} };
    const res = await handleMcpHttp(deps(() => reply), post({ jsonrpc: '2.0', id: 1, method: 'ping' }), 'p1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(reply);
  });
});
