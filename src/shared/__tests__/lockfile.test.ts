import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { logger } from '../logger';
import {
  LOCKFILE_NAME,
  LockfileBuilder,
  detectLockfileFormat,
  emptyLockfile,
  getLockfilePath,
  loadLockfile,
  lockfilesSemanticallyEqual,
  preserveResolvedVersion,
  saveLockfile,
  serializeLockfile,
} from '../lockfile';
import type { LockPluginEntry, LockSkillEntry, Lockfile } from '../../types/lockfile';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'capa-lockfile-test-'));
}

const sampleSkill: LockSkillEntry = {
  id: 'my-skill',
  source: 'github',
  repo: 'owner/repo',
  skillName: 'my-skill',
  requestedVersion: 'v1.2.3',
  requestedRef: null,
  resolvedRef: '5f8a3c2bcafe1234567890abcdef1234567890ab',
  resolvedVersion: 'v1.2.3',
};

const samplePlugin: LockPluginEntry = {
  id: 'my-plugin',
  source: 'github',
  repo: 'owner/plugin',
  subpath: null,
  requestedSearchName: null,
  requestedVersion: null,
  requestedRef: null,
  resolvedRef: '5f8a3c2bcafe1234567890abcdef1234567890ab',
  resolvedVersion: null,
  manifestName: 'my-plugin',
  manifestVersion: '0.4.0',
};

describe('lockfile', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  describe('getLockfilePath', () => {
    it('returns capabilities.lock under the project root when no config exists', () => {
      expect(getLockfilePath(projectDir)).toBe(join(projectDir, LOCKFILE_NAME));
    });

    it('co-locates the lockfile with .config/capabilities.yaml', () => {
      mkdirSync(join(projectDir, '.config'), { recursive: true });
      writeFileSync(join(projectDir, '.config', 'capabilities.yaml'), 'providers: []\n');
      expect(getLockfilePath(projectDir)).toBe(
        join(projectDir, '.config', LOCKFILE_NAME),
      );
    });

    it('co-locates the lockfile with .config/capa/config.toml', () => {
      mkdirSync(join(projectDir, '.config', 'capa'), { recursive: true });
      writeFileSync(
        join(projectDir, '.config', 'capa', 'config.toml'),
        'providers = []\n',
      );
      expect(getLockfilePath(projectDir)).toBe(
        join(projectDir, '.config', 'capa', LOCKFILE_NAME),
      );
    });
  });

  describe('active lock ownership and format', () => {
    it('does not revive or mutate unrelated locks when the active lock is missing', async () => {
      mkdirSync(join(projectDir, '.config', 'capa'), { recursive: true });
      writeFileSync(join(projectDir, '.config', 'capa', 'config.yaml'), 'providers: []');
      const orphan = join(projectDir, LOCKFILE_NAME);
      writeFileSync(orphan, 'not a valid lock');
      expect(await loadLockfile(projectDir)).toBeNull();
      expect(readFileSync(orphan, 'utf8')).toBe('not a valid lock');
      expect(existsSync(getLockfilePath(projectDir))).toBe(false);
    });

    it('matches the winning config format with YAML fallback', () => {
      expect(detectLockfileFormat(projectDir)).toBe('yaml');
      writeFileSync(join(projectDir, 'capabilities.json'), '{}');
      expect(detectLockfileFormat(projectDir)).toBe('json');
      writeFileSync(join(projectDir, 'capabilities.yaml'), 'providers: []');
      expect(detectLockfileFormat(projectDir)).toBe('yaml');
      writeFileSync(join(projectDir, 'capabilities.toml'), 'providers = []');
      expect(detectLockfileFormat(projectDir)).toBe('toml');
    });

    it('rewrites a format-only change without restamping metadata', async () => {
      const lock = { ...emptyLockfile(), skills: [sampleSkill] };
      writeFileSync(join(projectDir, 'capabilities.toml'), 'providers = []');
      writeFileSync(join(projectDir, LOCKFILE_NAME), serializeLockfile(lock, 'yaml'));
      await saveLockfile(projectDir, lock);
      expect(readFileSync(join(projectDir, LOCKFILE_NAME), 'utf8')).toMatch(/^version\s*=/m);
      expect((await loadLockfile(projectDir))?.generatedAt).toBe(lock.generatedAt);
    });

    it('reads reordered and commented empty TOML and YAML with TOML marker text', async () => {
      const path = join(projectDir, LOCKFILE_NAME);
      writeFileSync(path, '# pinned\ngenerator = "capa@test"\nversion = 1\nskills = []\nplugins = []\n');
      expect((await loadLockfile(projectDir))?.generator).toBe('capa@test');
      writeFileSync(path, 'version: 1\ngenerator: "[[skills]]"\nskills: []\nplugins: []\n');
      expect((await loadLockfile(projectDir))?.generator).toBe('[[skills]]');
    });

    it('uses an explicit private wrap lock without writing through linked config', async () => {
      mkdirSync(join(projectDir, '.config', 'capa'), { recursive: true });
      writeFileSync(join(projectDir, '.config', 'capa', 'config.toml'), 'providers = []');
      const realLock = getLockfilePath(projectDir);
      writeFileSync(realLock, 'leave real lock untouched');
      const privateLock = { path: join(projectDir, 'private.lock'), format: 'toml' as const };
      const lock = { ...emptyLockfile(), skills: [sampleSkill] };
      await saveLockfile(projectDir, lock, privateLock);
      expect((await loadLockfile(projectDir, privateLock))?.skills[0].id).toBe('my-skill');
      expect(readFileSync(realLock, 'utf8')).toBe('leave real lock untouched');
    });
  });

  describe('emptyLockfile', () => {
    it('produces a valid empty struct', () => {
      const lf = emptyLockfile();
      expect(lf.version).toBe(1);
      expect(lf.skills).toEqual([]);
      expect(lf.plugins).toEqual([]);
      expect(lf.generator).toMatch(/^capa@/);
    });
  });

  describe('serializeLockfile', () => {
    it('round-trips through yaml', () => {
      const lf: Lockfile = { ...emptyLockfile(), skills: [sampleSkill], plugins: [samplePlugin] };
      const text = serializeLockfile(lf, 'yaml');
      const parsed = yaml.load(text) as Lockfile;
      expect(parsed.version).toBe(1);
      expect(parsed.skills[0].resolvedRef).toBe(sampleSkill.resolvedRef);
      expect(parsed.plugins[0].manifestName).toBe('my-plugin');
    });

    it('round-trips through toml', async () => {
      writeFileSync(join(projectDir, 'capabilities.toml'), 'providers = []\n');
      const lf: Lockfile = { ...emptyLockfile(), skills: [sampleSkill], plugins: [samplePlugin] };
      await saveLockfile(projectDir, lf, 'toml');
      expect(existsSync(join(projectDir, LOCKFILE_NAME))).toBe(true);
      const loaded = await loadLockfile(projectDir);
      expect(loaded?.skills[0].resolvedRef).toBe(sampleSkill.resolvedRef);
      expect(loaded?.plugins[0].manifestName).toBe('my-plugin');
    });

    it('round-trips through json', () => {
      const lf: Lockfile = { ...emptyLockfile(), skills: [sampleSkill], plugins: [samplePlugin] };
      const text = serializeLockfile(lf, 'json');
      const parsed = JSON.parse(text) as Lockfile;
      expect(parsed.version).toBe(1);
      expect(parsed.skills[0].id).toBe('my-skill');
    });

    it('preserves generatedAt instead of refreshing it', () => {
      const lf: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
      };
      const text = serializeLockfile(lf, 'yaml');
      const parsed = yaml.load(text) as Lockfile;
      expect(parsed.generatedAt).toBe('2026-01-01T00:00:00.000Z');
    });
  });

  describe('lockfilesSemanticallyEqual / saveLockfile skip', () => {
    it('compares lock values independently of object order and omitted null metadata', () => {
      const first = { ...emptyLockfile(), skills: [sampleSkill] };
      const reordered = Object.fromEntries(Object.entries(sampleSkill).reverse().filter(([key]) => key !== 'requestedRef'));
      const second = { ...first, skills: [reordered] } as Lockfile;
      expect(lockfilesSemanticallyEqual(first, second)).toBe(true);
      expect(lockfilesSemanticallyEqual(first, { ...first, skills: [{ ...sampleSkill, resolvedRef: 'changed' }] })).toBe(false);
    });

    it('treats timestamp-only differences as equal', () => {
      const a: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
      };
      const b: Lockfile = {
        ...a,
        generatedAt: '2026-06-01T00:00:00.000Z',
      };
      expect(lockfilesSemanticallyEqual(a, b)).toBe(true);
    });

    it('skips rewriting the lockfile when pins are unchanged', async () => {
      const lf: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
      };
      await saveLockfile(projectDir, lf);
      const before = readFileSync(join(projectDir, LOCKFILE_NAME), 'utf-8');

      await saveLockfile(
        projectDir,
        { ...lf, generatedAt: '2026-12-31T23:59:59.000Z' },
      );
      const after = readFileSync(join(projectDir, LOCKFILE_NAME), 'utf-8');
      expect(after).toBe(before);
    });

    it('keeps semantic equality after a TOML round-trip with null fields', async () => {
      writeFileSync(join(projectDir, 'capabilities.toml'), 'providers = []\n');
      const lf: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
        plugins: [samplePlugin],
      };
      await saveLockfile(projectDir, lf);
      const onDisk = readFileSync(join(projectDir, LOCKFILE_NAME), 'utf-8');
      expect(onDisk).toMatch(/^version\s*=/m);

      const loaded = await loadLockfile(projectDir);
      expect(loaded).not.toBeNull();
      expect(lockfilesSemanticallyEqual(loaded!, lf)).toBe(true);
      expect(new LockfileBuilder(loaded).build().generatedAt).toBe(
        '2026-01-01T00:00:00.000Z',
      );
    });
  });

  describe('saveLockfile + loadLockfile', () => {
    it('returns null when no lockfile exists', async () => {
      const lf = await loadLockfile(projectDir);
      expect(lf).toBeNull();
    });

    it('writes and reads a YAML lockfile by default', async () => {
      const lf: Lockfile = { ...emptyLockfile(), skills: [sampleSkill] };
      await saveLockfile(projectDir, lf);
      expect(existsSync(join(projectDir, LOCKFILE_NAME))).toBe(true);
      expect(readFileSync(join(projectDir, LOCKFILE_NAME), 'utf-8')).toMatch(
        /^version:/m,
      );

      const loaded = await loadLockfile(projectDir);
      expect(loaded).not.toBeNull();
      expect(loaded!.skills.length).toBe(1);
      expect(loaded!.skills[0].id).toBe('my-skill');
      expect(loaded!.skills[0].resolvedRef).toBe(sampleSkill.resolvedRef);
    });

    it('writes JSON when capabilities.json exists', async () => {
      writeFileSync(join(projectDir, 'capabilities.json'), '{}');
      const lf: Lockfile = { ...emptyLockfile(), plugins: [samplePlugin] };
      await saveLockfile(projectDir, lf);

      expect(readFileSync(join(projectDir, LOCKFILE_NAME), 'utf-8')).toMatch(
        /^\{/,
      );
      const loaded = await loadLockfile(projectDir);
      expect(loaded).not.toBeNull();
      expect(loaded!.plugins.length).toBe(1);
      expect(loaded!.plugins[0].manifestName).toBe('my-plugin');
    });

    it('still loads a legacy yaml lockfile from disk', async () => {
      const lf: Lockfile = { ...emptyLockfile(), skills: [sampleSkill] };
      writeFileSync(join(projectDir, LOCKFILE_NAME), serializeLockfile(lf, 'yaml'));
      const loaded = await loadLockfile(projectDir);
      expect(loaded!.skills[0].id).toBe('my-skill');
    });

    it('round-trips providerConfig ownership and omits it when empty', async () => {
      const entry = {
        provider: 'gemini-cli',
        configPath: '.gemini/settings.json',
        keyPath: ['context', 'fileName'],
        values: ['GEMINI.md'],
        createdKey: true,
      };
      const builder = new LockfileBuilder(null);
      builder.setProviderConfig([entry]);
      await saveLockfile(projectDir, builder.build());

      const loaded = await loadLockfile(projectDir);
      expect(loaded!.providerConfig).toEqual([entry]);
      expect(new LockfileBuilder(loaded).getProviderConfig()).toEqual([entry]);

      const empty = new LockfileBuilder(null).build();
      expect('providerConfig' in empty).toBe(false);
      expect(serializeLockfile(empty, 'toml')).not.toContain('providerConfig');
    });

    it('forget hides pins from lookups, and build keeps the old pin only if nothing replaced it', () => {
      const entry = {
        provider: 'gemini-cli',
        configPath: '.gemini/settings.json',
        keyPath: ['context', 'fileName'],
        values: ['GEMINI.md'],
        createdKey: true,
      };
      const seed = new LockfileBuilder(null);
      seed.upsertSkill(sampleSkill);
      seed.upsertPlugin(samplePlugin);
      seed.setProviderConfig([entry]);
      const initial = seed.build();

      const some = new LockfileBuilder(initial);
      some.forget(['my-plugin', 'not-there']);
      expect(some.findSkill('my-skill', 'v1.2.3', null)).not.toBeNull();
      expect(some.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedVersion: null, requestedRef: null })).toBeNull();

      const all = new LockfileBuilder(initial);
      all.forget();
      expect(all.findSkill('my-skill', 'v1.2.3', null)).toBeNull();
      expect(all.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedVersion: null, requestedRef: null })).toBeNull();

      // The skill upgraded; the plugin failed (resolved, then removed), so its
      // last known-good pin is written back.
      const moved = { ...sampleSkill, resolvedRef: 'a'.repeat(40) };
      all.upsertSkill(moved);
      all.upsertPlugin({ ...samplePlugin, resolvedRef: 'b'.repeat(40) });
      all.removePlugin('my-plugin');
      const built = all.build();
      expect(built.skills).toEqual([moved]);
      expect(built.plugins).toEqual([samplePlugin]);
      expect(built.providerConfig).toEqual([entry]);

      // A forgotten pin for an entry removed from the capabilities file is pruned.
      all.pruneToIds(new Set(['my-skill']), new Set());
      expect(all.build().plugins).toEqual([]);

      // An upgrade that moves nothing leaves the file untouched.
      const noop = new LockfileBuilder(initial);
      noop.forget();
      noop.upsertSkill(sampleSkill);
      expect(noop.build().generatedAt).toBe(initial.generatedAt);
    });

    it('drops invalid providerConfig entries', async () => {
      const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
      writeFileSync(
        join(projectDir, LOCKFILE_NAME),
        yaml.dump({
          version: 1,
          skills: [],
          plugins: [],
          providerConfig: [{ provider: 'gemini-cli', values: 'nope' }],
        }),
      );
      const loaded = await loadLockfile(projectDir);
      expect(loaded!.providerConfig).toBeUndefined();
      warnSpy.mockRestore();
    });

    it('throws on a malformed lockfile (wrong version)', async () => {
      writeFileSync(join(projectDir, LOCKFILE_NAME), 'version: 99\nskills: []\nplugins: []\n');
      await expect(loadLockfile(projectDir)).rejects.toThrow(/Unsupported lockfile version/);
    });

    it('returns null on an empty lockfile', async () => {
      writeFileSync(join(projectDir, LOCKFILE_NAME), '');
      const lf = await loadLockfile(projectDir);
      expect(lf).toBeNull();
    });

    it('skips malformed skill/plugin entries with a warning', async () => {
      const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
      const lf = {
        version: 1,
        generator: 'capa@test',
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [
          sampleSkill,
          { id: 'bad-skill', source: 'github' },
          null,
        ],
        plugins: [
          samplePlugin,
          { repo: 'owner/missing-id' },
        ],
      };
      writeFileSync(join(projectDir, LOCKFILE_NAME), JSON.stringify(lf));
      const loaded = await loadLockfile(projectDir);
      expect(loaded!.skills).toHaveLength(1);
      expect(loaded!.skills[0].id).toBe('my-skill');
      expect(loaded!.plugins).toHaveLength(1);
      expect(loaded!.plugins[0].id).toBe('my-plugin');
      expect(warnSpy).toHaveBeenCalledWith('Lockfile: skipping invalid skill entry at index 1');
      expect(warnSpy).toHaveBeenCalledWith('Lockfile: skipping invalid skill entry at index 2');
      expect(warnSpy).toHaveBeenCalledWith('Lockfile: skipping invalid plugin entry at index 1');
      warnSpy.mockRestore();
    });
  });

  describe('LockfileBuilder', () => {
    it('preserves generatedAt when pins are unchanged', () => {
      const initial: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
      };
      const b = new LockfileBuilder(initial);
      b.upsertSkill(sampleSkill);
      expect(b.build().generatedAt).toBe('2026-01-01T00:00:00.000Z');
    });

    it('bumps generatedAt when a pin changes', () => {
      const initial: Lockfile = {
        ...emptyLockfile(),
        generatedAt: '2026-01-01T00:00:00.000Z',
        skills: [sampleSkill],
      };
      const b = new LockfileBuilder(initial);
      b.upsertSkill({ ...sampleSkill, resolvedRef: 'c'.repeat(40) });
      expect(b.build().generatedAt).not.toBe('2026-01-01T00:00:00.000Z');
    });

    it('stamps the current generator only when a pin changes (#310)', () => {
      const initial: Lockfile = {
        ...emptyLockfile(),
        generator: 'capa@2.2.0',
        skills: [sampleSkill],
      };
      const unchanged = new LockfileBuilder(initial);
      unchanged.upsertSkill(sampleSkill);
      expect(unchanged.build().generator).toBe('capa@2.2.0');

      const added = new LockfileBuilder(initial);
      added.upsertSkill({ ...sampleSkill, id: 'new-skill' });
      expect(added.build().generator).toBe(emptyLockfile().generator);
    });

    it('starts empty when given null', () => {
      const b = new LockfileBuilder(null);
      const lf = b.build();
      expect(lf.skills).toEqual([]);
      expect(lf.plugins).toEqual([]);
    });

    it('hydrates from an existing lockfile', () => {
      const initial: Lockfile = { ...emptyLockfile(), skills: [sampleSkill] };
      const b = new LockfileBuilder(initial);
      const found = b.findSkill('my-skill', 'v1.2.3', null);
      expect(found?.resolvedRef).toBe(sampleSkill.resolvedRef);
    });

    it('returns null when the requested version no longer matches', () => {
      const initial: Lockfile = { ...emptyLockfile(), skills: [sampleSkill] };
      const b = new LockfileBuilder(initial);
      expect(b.findSkill('my-skill', 'v9.9.9', null)).toBeNull();
    });

    it('returns null when the requested ref no longer matches', () => {
      const pinnedBySha: LockSkillEntry = {
        ...sampleSkill,
        requestedVersion: null,
        requestedRef: 'abc1234',
      };
      const initial: Lockfile = { ...emptyLockfile(), skills: [pinnedBySha] };
      const b = new LockfileBuilder(initial);
      expect(b.findSkill('my-skill', null, 'def5678')).toBeNull();
      expect(b.findSkill('my-skill', null, 'abc1234')?.resolvedRef).toBe(sampleSkill.resolvedRef);
    });

    it('upserts replaces previous entry by id', () => {
      const b = new LockfileBuilder(null);
      b.upsertSkill(sampleSkill);
      const updated: LockSkillEntry = { ...sampleSkill, resolvedRef: 'newshawith40chars1234567890abcdef12345678' };
      b.upsertSkill(updated);
      const lf = b.build();
      expect(lf.skills.length).toBe(1);
      expect(lf.skills[0].resolvedRef).toBe(updated.resolvedRef);
    });

    it('findPlugin filters by source + repo + subpath + version + ref', () => {
      const initial: Lockfile = { ...emptyLockfile(), plugins: [samplePlugin] };
      const b = new LockfileBuilder(initial);
      expect(b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedVersion: null, requestedRef: null })?.id).toBe(samplePlugin.id);
      expect(b.findPlugin({ source: 'github', repo: 'other/plugin', subpath: null, requestedVersion: null, requestedRef: null })).toBeNull();
      expect(b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedVersion: 'v1.0.0', requestedRef: null })).toBeNull();
    });

    it('findPlugin distinguishes entries by subpath', () => {
      const pluginAtRoot = { ...samplePlugin, id: 'root-plugin', subpath: null };
      const pluginAtSub = { ...samplePlugin, id: 'sub-plugin', subpath: 'plugins/frontend' };
      const b = new LockfileBuilder({ ...emptyLockfile(), plugins: [pluginAtRoot, pluginAtSub] });
      expect(b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedVersion: null, requestedRef: null })?.id).toBe('root-plugin');
      expect(b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: 'plugins/frontend', requestedVersion: null, requestedRef: null })?.id).toBe('sub-plugin');
      expect(b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: 'plugins/other', requestedVersion: null, requestedRef: null })).toBeNull();
    });

    it('findPluginForInstallId recovers a nested pin when the declaration has no subpath', () => {
      const nested: LockPluginEntry = {
        ...samplePlugin,
        id: 'widget',
        repo: 'acme/plugins-monorepo',
        subpath: 'widget',
        resolvedVersion: 'v1.2.3',
      };
      const b = new LockfileBuilder({ ...emptyLockfile(), plugins: [nested] });
      const query = {
        source: 'github' as const,
        repo: 'acme/plugins-monorepo',
        requestedVersion: null,
        requestedRef: null,
      };

      expect(b.findPlugin({ ...query, subpath: null })).toBeNull();
      expect(b.findPluginForInstallId('widget', query)?.resolvedVersion).toBe('v1.2.3');
      expect(b.findPluginForInstallId('widget', { ...query, repo: 'other/repo' })).toBeNull();
      expect(
        b.findPluginForInstallId('widget', { ...query, requestedVersion: 'v9.9.9' }),
      ).toBeNull();
    });

    it('findPluginForInstallId ignores a search-form entry with the same install id', () => {
      const searched: LockPluginEntry = {
        ...samplePlugin,
        id: 'widget',
        repo: 'acme/plugins-monorepo',
        subpath: 'widget',
        requestedSearchName: 'widget',
        resolvedVersion: 'v1.2.3',
      };
      const b = new LockfileBuilder({ ...emptyLockfile(), plugins: [searched] });
      expect(
        b.findPluginForInstallId('widget', {
          source: 'github',
          repo: 'acme/plugins-monorepo',
          requestedVersion: null,
          requestedRef: null,
        }),
      ).toBeNull();
    });

    it('findPlugin pivots on requestedSearchName and ignores the resolved subpath', () => {
      const searched: LockPluginEntry = {
        ...samplePlugin,
        id: 'searched-plugin',
        subpath: 'plugins/code-review',
        requestedSearchName: 'code-review',
      };
      const exact: LockPluginEntry = {
        ...samplePlugin,
        id: 'exact-plugin',
        subpath: 'plugins/code-review',
        requestedSearchName: null,
      };
      const b = new LockfileBuilder({ ...emptyLockfile(), plugins: [searched, exact] });

      expect(
        b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedSearchName: 'code-review', requestedVersion: null, requestedRef: null })?.id
      ).toBe('searched-plugin');

      expect(
        b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: 'plugins/code-review', requestedSearchName: null, requestedVersion: null, requestedRef: null })?.id
      ).toBe('exact-plugin');

      expect(
        b.findPlugin({ source: 'github', repo: 'owner/plugin', subpath: null, requestedSearchName: 'debugger', requestedVersion: null, requestedRef: null })
      ).toBeNull();
    });

    it('pruneToIds drops entries not in the provided sets', () => {
      const b = new LockfileBuilder(null);
      b.upsertSkill(sampleSkill);
      b.upsertSkill({ ...sampleSkill, id: 'other-skill' });
      b.upsertPlugin(samplePlugin);
      b.pruneToIds(new Set(['my-skill']), new Set());
      const lf = b.build();
      expect(lf.skills.map((s) => s.id)).toEqual(['my-skill']);
      expect(lf.plugins).toEqual([]);
    });

    it('build sorts entries by id for stable diffs', () => {
      const b = new LockfileBuilder(null);
      b.upsertSkill({ ...sampleSkill, id: 'zeta' });
      b.upsertSkill({ ...sampleSkill, id: 'alpha' });
      const lf = b.build();
      expect(lf.skills.map((s) => s.id)).toEqual(['alpha', 'zeta']);
    });

    it('upserts and prunes hook entries', () => {
      const b = new LockfileBuilder(null);
      b.upsertHook({
        id: 'remote-hook',
        source: 'remote',
        repo: null,
        url: 'https://example.com/x.sh',
        requestedVersion: null,
        requestedRef: null,
        resolvedRef: null,
        resolvedVersion: null,
        bodySha256: 'a'.repeat(64),
      });
      b.upsertHook({
        id: 'gh-hook',
        source: 'github',
        repo: 'owner/repo',
        url: null,
        requestedVersion: 'v1.0.0',
        requestedRef: null,
        resolvedRef: 'b'.repeat(40),
        resolvedVersion: 'v1.0.0',
        bodySha256: 'b'.repeat(64),
      });
      let lf = b.build();
      expect(lf.hooks.map((h) => h.id)).toEqual(['gh-hook', 'remote-hook']);

      b.pruneToIds(new Set(), new Set(), new Set(['gh-hook']));
      lf = b.build();
      expect(lf.hooks.map((h) => h.id)).toEqual(['gh-hook']);
    });
  });
});

describe('preserveResolvedVersion', () => {
  const sha = 'a'.repeat(40);

  it('keeps the tag already recorded for the same pinned commit', () => {
    expect(
      preserveResolvedVersion(
        { resolvedSha: sha, resolvedVersion: null },
        { resolvedRef: sha, resolvedVersion: 'v1.2.3' },
      ),
    ).toBe('v1.2.3');
  });

  it('prefers a version the snapshot just resolved', () => {
    expect(
      preserveResolvedVersion(
        { resolvedSha: sha, resolvedVersion: 'v2.0.0' },
        { resolvedRef: sha, resolvedVersion: 'v1.2.3' },
      ),
    ).toBe('v2.0.0');
  });

  it('does not reuse a tag recorded for a different commit', () => {
    expect(
      preserveResolvedVersion(
        { resolvedSha: sha, resolvedVersion: null },
        { resolvedRef: 'b'.repeat(40), resolvedVersion: 'v1.2.3' },
      ),
    ).toBeNull();
  });

  it('stays null when nothing was discovered before', () => {
    expect(
      preserveResolvedVersion({ resolvedSha: sha, resolvedVersion: null }, null),
    ).toBeNull();
  });

  it('treats uppercase and lowercase hex as the same commit', () => {
    expect(
      preserveResolvedVersion(
        { resolvedSha: sha, resolvedVersion: null },
        { resolvedRef: sha.toUpperCase(), resolvedVersion: 'v1.2.3' },
      ),
    ).toBe('v1.2.3');
  });
});
