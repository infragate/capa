import { describe, it, expect } from 'bun:test';
import { LockfileBuilder } from '../../../shared/lockfile';
import type { LockHookEntry, LockPluginEntry, LockSkillEntry } from '../../../types/lockfile';
import { formatUpgradeSummary, summarizeUpgrade, unknownLockIds } from '../upgrade';

const sha = (c: string) => c.repeat(40);

const skill = (over: Partial<LockSkillEntry> = {}): LockSkillEntry => ({
  id: 'branch-skill',
  source: 'github',
  repo: 'owner/skills',
  skillName: 'branch-skill',
  requestedVersion: 'main',
  requestedRef: null,
  resolvedRef: sha('a'),
  resolvedVersion: null,
  ...over,
});

const plugin = (over: Partial<LockPluginEntry> = {}): LockPluginEntry => ({
  id: 'my-plugin',
  source: 'github',
  repo: 'owner/plugin',
  subpath: null,
  requestedSearchName: null,
  requestedVersion: null,
  requestedRef: null,
  resolvedRef: sha('b'),
  resolvedVersion: 'v0.3.1',
  manifestName: 'my-plugin',
  manifestVersion: '0.3.1',
  ...over,
});

const hook = (over: Partial<LockHookEntry> = {}): LockHookEntry => ({
  id: 'remote-hook',
  source: 'remote',
  repo: null,
  url: 'https://example.com/hook.sh',
  requestedVersion: null,
  requestedRef: null,
  resolvedRef: null,
  resolvedVersion: null,
  bodySha256: sha('c'),
  ...over,
});

function lock(skills: LockSkillEntry[], plugins: LockPluginEntry[], hooks: LockHookEntry[] = []) {
  const b = new LockfileBuilder(null);
  skills.forEach((s) => b.upsertSkill(s));
  plugins.forEach((p) => b.upsertPlugin(p));
  hooks.forEach((h) => b.upsertHook(h));
  return b.build();
}

describe('capa upgrade', () => {
  const before = lock(
    [skill(), skill({ id: 'tagged', requestedVersion: 'v1.2.3', resolvedVersion: 'v1.2.3' })],
    [plugin(), plugin({ id: 'still', resolvedRef: sha('d') }), plugin({ id: 'pinned-plugin', requestedRef: sha('e'), resolvedRef: sha('e') })],
    [hook()],
  );
  const after = lock(
    [skill({ resolvedRef: sha('1') }), skill({ id: 'tagged', requestedVersion: 'v1.2.3', resolvedVersion: 'v1.2.3' })],
    [plugin({ resolvedRef: sha('2'), resolvedVersion: 'v0.4.0' }), plugin({ id: 'still', resolvedRef: sha('d') }), plugin({ id: 'pinned-plugin', requestedRef: sha('e'), resolvedRef: sha('e') })],
    [hook({ bodySha256: sha('f') })],
  );

  it('reports ids with no pin in the lock', () => {
    expect(unknownLockIds(before, ['my-plugin', 'remote-hook', 'nope'])).toEqual(['nope']);
    expect(unknownLockIds(null, ['x'])).toEqual(['x']);
  });

  it('diffs the old and new lock into upgraded, unchanged and pinned', () => {
    const s = summarizeUpgrade(before, after);
    expect(s.upgraded.map((r) => `${r.kind} ${r.id}: ${r.from} -> ${r.to}`).sort()).toEqual([
      'hook remote-hook: body ccccccc -> body fffffff',
      'plugin my-plugin: v0.3.1 (bbbbbbb) -> v0.4.0 (2222222)',
      'skill branch-skill: main (aaaaaaa) -> main (1111111)',
    ]);
    expect(s.unchanged).toBe(1);
    expect(s.pinned.map((r) => `${r.id}: ${r.pin}`).sort()).toEqual([
      'pinned-plugin: ref eeeeeee',
      'tagged: version v1.2.3',
    ]);
    expect(formatUpgradeSummary(s, 'capabilities.yaml')[0]).toBe('Upgraded 3, unchanged 1, pinned 2');
  });

  it('only counts the requested ids', () => {
    const s = summarizeUpgrade(before, after, ['my-plugin', 'still']);
    expect(s.upgraded.map((r) => r.id)).toEqual(['my-plugin']);
    expect(s.unchanged).toBe(1);
    expect(s.pinned).toEqual([]);
  });

  it('keeps a skill and a hook that share an id apart', () => {
    const b = lock([skill({ id: 'shared' })], [], [hook({ id: 'shared' })]);
    const a = lock([skill({ id: 'shared' })], [], [hook({ id: 'shared', bodySha256: sha('f') })]);
    const s = summarizeUpgrade(b, a, ['shared']);
    expect(s.upgraded.map((r) => `${r.kind} ${r.from} -> ${r.to}`)).toEqual(['hook body ccccccc -> body fffffff']);
    expect(s.unchanged).toBe(1);
    expect(unknownLockIds(b, ['shared'])).toEqual([]);
  });

  it('lists entries that had no previous pin as new', () => {
    const s = summarizeUpgrade(null, after, ['branch-skill']);
    expect(s.upgraded).toEqual([{ kind: 'skill', id: 'branch-skill', from: 'new', to: 'main (1111111)' }]);
  });
});

describe('capa upgrade with ids and no lock', () => {
  it('rejects the ids instead of upgrading everything', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { spyOn } = await import('bun:test');
    const install = await import('../install');
    const { upgradeCommand } = await import('../upgrade');
    const dir = mkdtempSync(join(tmpdir(), 'capa-upgrade-nolock-'));
    writeFileSync(join(dir, 'capabilities.yaml'), 'providers: []\n');
    const cwd = spyOn(process, 'cwd').mockReturnValue(dir);
    const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const installSpy = spyOn(install, 'installCommand').mockResolvedValue(undefined);
    try {
      await expect(upgradeCommand(['typo-id'])).rejects.toThrow(/^exit [1-9]/);
      expect(installSpy).not.toHaveBeenCalled();
    } finally {
      installSpy.mockRestore();
      exit.mockRestore();
      cwd.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
