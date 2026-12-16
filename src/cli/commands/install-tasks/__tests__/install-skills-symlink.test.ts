import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { validateInstallPathsTask } from '../validate-install-paths';
import { installSkillsTask } from '../install-skills';
import type { InstallCtx } from '../context';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('installSkillsTask with a symlinked skills dir', () => {
  it('reports the symlink once, then one line for the skills it blocked', async () => {
    dir = mkdtempSync(join(tmpdir(), 'capa-skills-symlink-'));
    mkdirSync(join(dir, 'skills'));
    mkdirSync(join(dir, '.claude'));
    symlinkSync(join(dir, 'skills'), join(dir, '.claude', 'skills'), 'junction');

    const skills = ['a', 'b', 'c'].map((id) => ({
      id,
      type: 'inline' as const,
      def: { content: `---\nname: ${id}\ndescription: x\n---\nbody` },
    }));
    const ctx = {
      projectPath: dir,
      projectId: 'p',
      resolvedProviders: ['claude-code'],
      capabilitiesToUse: { providers: ['claude-code'], skills },
      capabilitiesFile: { path: join(dir, 'capabilities.yaml') },
      installErrorMode: 'warn',
      failed: 0,
      added: 0,
      skipped: 0,
      warnings: [],
      errors: [],
      resolvedRepos: new Map(),
      db: {},
      settings: {},
    } as unknown as InstallCtx;
    const task = { output: '', title: '' };

    await validateInstallPathsTask().task(ctx, task as never);
    await installSkillsTask().task(ctx, task as never);

    expect(ctx.failures).toHaveLength(2);
    expect(ctx.failures![0]).toContain('Refusing to install through symlink');
    expect(ctx.failures![1]).toBe(
      '3 skill(s) not installed because of the problem above: a, b, c',
    );
    // The symlink itself, plus each of the three skills.
    expect(ctx.failed).toBe(4);
    expect(task.title).toBe('Installing skills — 3 of 3 failed');
  });
});
