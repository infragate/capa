import { describe, expect, it } from 'bun:test';
import {
  fetchCheckingRedirects,
  isPrivateHost,
  readTextCapped,
  sameOriginOrPublicHttps,
  assertPublicHttpsUrl,
  isBlockedHostnameOrIp,
} from '../safe-remote-url';

describe('safe-remote-url', () => {
  describe('isBlockedHostnameOrIp', () => {
    it('blocks localhost and loopback', () => {
      expect(isBlockedHostnameOrIp('localhost')).toBe(true);
      expect(isBlockedHostnameOrIp('127.0.0.1')).toBe(true);
      expect(isBlockedHostnameOrIp('::1')).toBe(true);
    });

    it('blocks private and link-local ranges', () => {
      expect(isBlockedHostnameOrIp('10.0.0.1')).toBe(true);
      expect(isBlockedHostnameOrIp('192.168.1.1')).toBe(true);
      expect(isBlockedHostnameOrIp('172.16.0.1')).toBe(true);
      expect(isBlockedHostnameOrIp('169.254.169.254')).toBe(true);
    });

    it('blocks WHATWG-serialized IPv4-mapped IPv6 and trailing-dot names', () => {
      expect(isBlockedHostnameOrIp(new URL('https://[::ffff:169.254.169.254]/').hostname)).toBe(true);
      expect(isBlockedHostnameOrIp('[::ffff:a00:1]')).toBe(true);
      expect(isBlockedHostnameOrIp('[::ffff:808:808]')).toBe(false);
      expect(isBlockedHostnameOrIp('metadata.google.internal.')).toBe(true);
    });

    it('allows public hostnames and IPs', () => {
      expect(isBlockedHostnameOrIp('example.com')).toBe(false);
      expect(isBlockedHostnameOrIp('8.8.8.8')).toBe(false);
    });
  });

  describe('assertPublicHttpsUrl', () => {
    it('rejects non-https schemes', async () => {
      await expect(assertPublicHttpsUrl('http://example.com/x')).rejects.toThrow(/https/i);
      await expect(assertPublicHttpsUrl('file:///etc/passwd')).rejects.toThrow(/https/i);
    });

    it('rejects credentials in the URL', async () => {
      await expect(
        assertPublicHttpsUrl('https://user:pass@example.com/x'),
      ).rejects.toThrow(/credentials/i);
    });

    it('rejects private IP literals', async () => {
      await expect(assertPublicHttpsUrl('https://127.0.0.1/secret')).rejects.toThrow();
      await expect(assertPublicHttpsUrl('https://10.0.0.5/secret')).rejects.toThrow();
    });

    it('accepts a public https IP literal', async () => {
      const u = await assertPublicHttpsUrl('https://8.8.8.8/SKILL.md');
      expect(u.hostname).toBe('8.8.8.8');
    });
  });

  describe('fetchCheckingRedirects', () => {
    it('does not follow a redirect to a private address', async () => {
      const hits: string[] = [];
      const fetchImpl = async (url: string) => {
        hits.push(url);
        return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest' } });
      };
      await expect(
        fetchCheckingRedirects('https://8.8.8.8/x', { method: 'POST', body: 'a' }, assertPublicHttpsUrl, fetchImpl),
      ).rejects.toThrow();
      expect(hits).toEqual(['https://8.8.8.8/x']);
    });

    it('turns a POST into a GET on 302 and keeps it on 307', async () => {
      const seen: Array<[string, string | undefined, unknown]> = [];
      const fetchImpl = async (url: string, init: RequestInit) => {
        seen.push([url, init.method, init.body]);
        if (url.endsWith('/a')) return new Response(null, { status: 302, headers: { location: '/b' } });
        if (url.endsWith('/b')) return new Response('ok');
        return new Response(null, { status: 307, headers: { location: '/a' } });
      };
      const check = sameOriginOrPublicHttps('http://127.0.0.1:9/start');
      const res = await fetchCheckingRedirects('http://127.0.0.1:9/start', { method: 'POST', body: 'x' }, check, fetchImpl);
      expect(await res.text()).toBe('ok');
      expect(seen).toEqual([
        ['http://127.0.0.1:9/start', 'POST', 'x'],
        ['http://127.0.0.1:9/a', 'POST', 'x'],
        ['http://127.0.0.1:9/b', 'GET', undefined],
      ]);
    });

    it('drops secret headers, custom ones too, when a redirect changes origin, keeps them otherwise', async () => {
      const seen: (string | null)[][] = [];
      const targets = ['https://a.example/2', 'https://b.example/3'];
      await fetchCheckingRedirects(
        'https://a.example/1',
        { method: 'POST', headers: { Authorization: 'Bearer x', 'X-API-Key': 'k', Accept: 'a/b' }, body: '{}' },
        async () => {},
        async (_url, init) => {
          const headers = new Headers(init.headers);
          seen.push(['authorization', 'x-api-key', 'accept'].map((name) => headers.get(name)));
          const location = targets.shift();
          return location ? new Response(null, { status: 307, headers: { location } }) : new Response('ok');
        },
      );
      expect(seen).toEqual([['Bearer x', 'k', 'a/b'], ['Bearer x', 'k', 'a/b'], [null, null, 'a/b']]);
    });

    it('lets a configured private URL redirect only within its origin or to public https', async () => {
      const check = sameOriginOrPublicHttps('http://10.0.0.5/token');
      await expect(check('http://10.0.0.5/other')).resolves.toBeUndefined();
      await expect(check('http://10.0.0.6/token')).rejects.toThrow();
    });
  });

  describe('isPrivateHost', () => {
    it('is true only for private literals, private-use names and loopback', async () => {
      expect(await isPrivateHost('127.0.0.1')).toBe(true);
      expect(await isPrivateHost('10.1.2.3')).toBe(true);
      expect(await isPrivateHost('mcp.corp.internal')).toBe(true);
      expect(await isPrivateHost('auth.example.test')).toBe(true);
      expect(await isPrivateHost('8.8.8.8')).toBe(false);
    });
  });

  describe('readTextCapped', () => {
    it('rejects an oversized Content-Length without reading', async () => {
      const res = new Response('x', { headers: { 'content-length': '999999' } });
      await expect(readTextCapped(res, 10)).rejects.toThrow(/too large/);
    });

    it('stops reading a body that passes the cap', async () => {
      await expect(readTextCapped(new Response('é'.repeat(6)), 10)).rejects.toThrow(/too large/);
      expect(await readTextCapped(new Response('é'.repeat(5)), 10)).toBe('ééééé');
    });
  });
});
