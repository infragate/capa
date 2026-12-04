import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { LockfileBuilder } from '../../../shared/lockfile';
import { resolvePlugins } from '../plugin-install';
import type { Capabilities } from '../../../types/capabilities';
import type { Hook } from '../../../types/hooks';

/** Harness variants end to end through resolvePlugins (#381). */
describe('resolvePlugins with harness plugin variants', () => {
  let dir: string;
  let snapshotDir: string;
  let projectPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'capa-plugin-variants-'));
    snapshotDir = join(dir, 'snapshot');
    projectPath = join(dir, 'project');
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(join(projectPath, 'capabilities.yaml'), 'providers: [claude-code]\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(rel: string, data: unknown): void {
    const abs = join(snapshotDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof data === 'string' ? data : JSON.stringify(data));
  }

  function run(hooks: Hook[] = []) {
    const caps: Capabilities = {
      providers: ['claude-code', 'cursor', 'codex'],
      skills: [],
      servers: [],
      tools: [],
      hooks,
      plugins: [{ type: 'github', def: { repo: 'owner/sp' } }],
    };
    return resolvePlugins(
      caps,
      projectPath,
      'proj-variants',
      (async () => new Response()) as never,
      null as never,
      async () => ({ snapshotDir, resolvedSha: 'a'.repeat(40), resolvedVersion: null }),
      join(projectPath, 'capabilities.yaml'),
      new LockfileBuilder(null),
      {
        pluginsBaseDir: join(dir, 'plugins'),
        pluginDataBaseDir: join(dir, 'data'),
        materializeProjectSkills: false,
      },
    );
  }

  function superpowersLike(): void {
    write('.claude-plugin/plugin.json', { name: 'sp' });
    write('hooks/hooks.json', {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|clear|compact',
            hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start' }],
          },
        ],
      },
    });
    write('.cursor-plugin/plugin.json', { name: 'sp', hooks: './hooks/hooks-cursor.json' });
    write('hooks/hooks-cursor.json', {
      version: 1,
      hooks: { sessionStart: [{ command: './hooks/run-hook.cmd session-start' }] },
    });
    write('.codex-plugin/plugin.json', { name: 'sp', hooks: {} });
  }

  it('scopes a hook two variants declare to those two, never to Codex', async () => {
    superpowersLike();
    const { mergedCapabilities, warnings } = await run();
    const hooks = mergedCapabilities.hooks ?? [];
    expect(hooks).toHaveLength(1);
    expect(hooks[0].providers).toEqual(['claude-code', 'cursor']);
    expect(warnings.filter((w) => w.includes('nothing capa can install'))).toEqual([]);
  });

  it('scopes a legacy unscoped hook of the plugin and does not call it empty', async () => {
    superpowersLike();
    const first = await run();
    const legacy = (first.mergedCapabilities.hooks ?? []).map((h) => {
      const { providers: _p, ...rest } = h;
      return rest as Hook;
    });
    const { mergedCapabilities, warnings } = await run(legacy);
    const hooks = mergedCapabilities.hooks ?? [];
    expect(hooks).toHaveLength(1);
    expect(hooks[0].providers).toEqual(['claude-code', 'cursor']);
    expect(warnings.filter((w) => w.includes('nothing capa can install'))).toEqual([]);
  });

  it('warns about unknown plugin-root placeholders only', async () => {
    write('.claude-plugin/plugin.json', {
      name: 'sp',
      hooks: {
        SessionStart: [{ hooks: [{ type: 'prompt', prompt: 'Read ${CLAUDE_PLUGIN_ROOT}/a.md' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'sh ${QODER_PLUGIN_ROOT}/b.sh' }] }],
      },
    });
    const { warnings } = await run();
    const unknown = warnings.filter((w) => w.includes('which capa does not know'));
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toContain('${QODER_PLUGIN_ROOT}');
  });
});
