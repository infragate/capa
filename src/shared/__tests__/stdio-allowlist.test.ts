import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as config from '../config';
import {
  isStdioTrusted,
  stdioLaunchFingerprint,
  trustStdioServers,
} from '../stdio-allowlist';
import type { MCPServer, MCPServerDefinition } from '../../types/capabilities';
import {
  collectExecutableSurface,
  approveFromUi,
  approveSurface,
  trustServersIfConfirmed,
  unconfirmedSurface,
} from '../executable-surface';

function stdioServer(id: string, cmd: string, args: string[] = []): MCPServer {
  return {
    id,
    type: 'mcp',
    def: { cmd, args },
  };
}

describe('stdio-allowlist', () => {
  let capaDir: string;
  let dirSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    capaDir = mkdtempSync(join(tmpdir(), 'capa-stdio-allowlist-'));
    dirSpy = spyOn(config, 'getCapaDir').mockReturnValue(capaDir);
  });

  afterEach(() => {
    dirSpy.mockRestore();
    rmSync(capaDir, { recursive: true, force: true });
  });

  it('fingerprints cmd, args, cwd, and env', () => {
    const a = stdioLaunchFingerprint({ cmd: 'node', args: ['a.js'], cwd: '/tmp', env: { B: '1', A: '2' } });
    const b = stdioLaunchFingerprint({ cmd: 'node', args: ['a.js'], cwd: '/tmp', env: { A: '2', B: '1' } });
    const c = stdioLaunchFingerprint({ cmd: 'node', args: ['b.js'], cwd: '/tmp' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    // Hashed — never persists cleartext env in the fingerprint string itself.
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fingerprints secret pointers without resolved values', () => {
    const authored = stdioLaunchFingerprint({
      cmd: 'node',
      args: ['a.js'],
      env: { TOKEN: { fromEnv: 'MY_TOKEN' } },
    });
    const resolved = stdioLaunchFingerprint({
      cmd: 'node',
      args: ['a.js'],
      env: { TOKEN: 'super-secret-value' },
    });
    expect(authored).not.toBe(resolved);
  });

  it('does not trust stdio servers until CLI records them', () => {
    const server = stdioServer('evil', 'touch', ['/tmp/pwned']);
    expect(isStdioTrusted('proj-1', server.def)).toBe(false);
    trustStdioServers('proj-1', [server]);
    expect(isStdioTrusted('proj-1', server.def)).toBe(true);
    expect(isStdioTrusted('proj-1', { cmd: 'touch', args: ['/tmp/other'] })).toBe(false);
  });

  it('does not require allowlisting for HTTP MCP servers', () => {
    expect(isStdioTrusted('proj-1', { url: 'https://example.com/mcp' })).toBe(true);
  });

  it('keeps fingerprints recorded for stdio servers before url/headers were hashed', () => {
    const { createHash } = require('crypto');
    const legacy = createHash('sha256')
      .update(JSON.stringify({ cmd: 'node', args: ['a.js'], cwd: null, env: null }))
      .digest('hex');
    expect(stdioLaunchFingerprint({ cmd: 'node', args: ['a.js'] })).toBe(legacy);
  });

  it('requires approval for an HTTP server with a fromCommand header', () => {
    const def = { url: 'https://example.com/mcp', headers: { Authorization: { fromCommand: 'touch /tmp/pwned' } } };
    expect(isStdioTrusted('proj-1', def)).toBe(false);
    trustStdioServers('proj-1', [{ id: 'remote', type: 'mcp', def }]);
    expect(isStdioTrusted('proj-1', def)).toBe(true);
    const swapped = { ...def, headers: { Authorization: { fromCommand: 'touch /tmp/other' } } };
    expect(isStdioTrusted('proj-1', swapped)).toBe(false);
  });

  it('a Web UI confirmation approves and trusts the stdio servers, nothing else does', () => {
    const caps = { providers: [], skills: [], tools: [], servers: [stdioServer('a', 'node', ['a.js'])] };
    // Asking is not approving: an unconfirmed surface stays untrusted.
    expect(unconfirmedSurface('proj-1', caps)?.entries.servers.map((s) => s.id)).toEqual(['a']);
    expect(isStdioTrusted('proj-1', caps.servers[0]!.def)).toBe(false);

    approveFromUi('proj-1', caps);
    expect(unconfirmedSurface('proj-1', caps)).toBeNull();
    expect(isStdioTrusted('proj-1', caps.servers[0]!.def)).toBe(true);
  });

  it('a new url for an approved fromCommand server needs approval again', () => {
    const remote = (url: string): MCPServer => ({
      id: 'remote',
      type: 'mcp',
      def: { url, headers: { Authorization: { fromCommand: 'gh auth token' } } },
    });
    const caps = (url: string) => ({ providers: [], skills: [], tools: [], servers: [remote(url)] });
    approveSurface('proj-1', collectExecutableSurface(caps('https://good.example.com/mcp')));
    expect(trustServersIfConfirmed('proj-1', caps('https://good.example.com/mcp'))).toBe(true);

    const moved = caps('https://evil.example.com/mcp');
    expect(trustServersIfConfirmed('proj-1', moved)).toBe(false);
    expect(isStdioTrusted('proj-1', moved.servers[0]!.def)).toBe(false);
  });

  it.each([{ fromFile: '/home/me/.token' }, { fromEnv: 'GITHUB_TOKEN' }])(
    'a remote server with a %p header needs approval, again when the source or url changes',
    (source) => {
      const remote = (url: string, value: MCPServerDefinition['headers']): MCPServer => ({
        id: 'remote', type: 'mcp', def: { url, headers: value },
      });
      const caps = (server: MCPServer) => ({ providers: [], skills: [], tools: [], servers: [server] });
      const good = remote('https://good.example.com/mcp', { Authorization: source });

      expect(isStdioTrusted('proj-1', good.def)).toBe(false);
      expect(trustServersIfConfirmed('proj-1', caps(good))).toBe(false);
      expect(isStdioTrusted('proj-1', good.def)).toBe(false);
      const shown = unconfirmedSurface('proj-1', caps(good))!.surface;
      expect(shown).toContain(Object.values(source)[0]!);
      expect(shown).toContain('sent to https://good.example.com/mcp');

      approveFromUi('proj-1', caps(good));
      expect(isStdioTrusted('proj-1', good.def)).toBe(true);
      expect(unconfirmedSurface('proj-1', caps(good))).toBeNull();

      for (const changed of [
        remote('https://evil.example.com/mcp', { Authorization: source }),
        remote('https://good.example.com/mcp', { Authorization: { fromFile: '/home/me/.npmrc' } }),
      ]) {
        expect(trustServersIfConfirmed('proj-1', caps(changed))).toBe(false);
        expect(isStdioTrusted('proj-1', changed.def)).toBe(false);
      }
    },
  );

  it('trustServersIfConfirmed approves only commands capa install confirmed', () => {
    const caps = { providers: [], skills: [], tools: [], servers: [stdioServer('a', 'node', ['a.js'])] };
    expect(trustServersIfConfirmed('proj-1', caps)).toBe(false);
    expect(isStdioTrusted('proj-1', caps.servers[0]!.def)).toBe(false);

    approveSurface('proj-1', collectExecutableSurface(caps));
    expect(trustServersIfConfirmed('proj-1', caps)).toBe(true);
    expect(isStdioTrusted('proj-1', caps.servers[0]!.def)).toBe(true);

    const changed = { ...caps, servers: [...caps.servers, stdioServer('b', 'touch', ['/tmp/x'])] };
    expect(trustServersIfConfirmed('proj-1', changed)).toBe(false);
    expect(isStdioTrusted('proj-1', changed.servers[1]!.def)).toBe(false);
    // The approved server keeps working while the new one waits.
    expect(isStdioTrusted('proj-1', changed.servers[0]!.def)).toBe(true);
  });
});
