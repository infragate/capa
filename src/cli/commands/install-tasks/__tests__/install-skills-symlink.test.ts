import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { validateInstallPathsTask } from '../validate-install-paths';
import { installSkillsTask } from '../install-skills';
import type { InstallCtx } from '../context';
import { CapaDatabase } from '../../../../db/database';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('installSkillsTask with a symlinked skills dir', () => {
  it('reports a link that leaves the project once, then one line for the skills it blocked', async () => {
    dir = mkdtempSync(join(tmpdir(), 'capa-skills-symlink-'));
    mkdirSync(join(dir, 'outside'));
    mkdirSync(join(dir, 'project', '.claude'), { recursive: true });
    symlinkSync(join(dir, 'outside'), join(dir, 'project', '.claude', 'skills'), 'junction');

    const skills = ['a', 'b', 'c'].map((id) => ({
      id,
      type: 'inline' as const,
      def: { content: `---\nname: ${id}\ndescription: x\n---\nbody` },
    }));
    const ctx = {
      projectPath: join(dir, 'project'),
      projectId: 'p',
      resolvedProviders: ['claude-code'],
      capabilitiesToUse: { providers: ['claude-code'], skills },
      capabilitiesFile: { path: join(dir, 'project', 'capabilities.yaml') },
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
    expect(ctx.failures![0]).toContain('outside this project');
    expect(ctx.failures![1]).toBe(
      '3 skill(s) not installed for Claude Code because of the problem above: a, b, c',
    );
    // Both are about the project's layout: running again won't fix them.
    expect(ctx.setupFailures).toEqual(ctx.failures);
    // The symlink itself, plus each of the three skills.
    expect(ctx.failed).toBe(4);
    expect(task.title).toBe('Installing skills — 3 of 3 failed');
  });
});

describe('installSkillsTask with one agent blocked and one writable', () => {
  it('counts a skill that also failed for the writable agent once, on top of the blocked ones', async () => {
    dir = mkdtempSync(join(tmpdir(), 'capa-skills-mixed-'));
    const projectPath = join(dir, 'project');
    mkdirSync(join(dir, 'outside'));
    mkdirSync(join(projectPath, '.claude'), { recursive: true });
    symlinkSync(join(dir, 'outside'), join(projectPath, '.claude', 'skills'), 'junction');
    const dbDir = mkdtempSync(join(tmpdir(), 'capa-skills-mixed-db-'));
    const db = new CapaDatabase(join(dbDir, 'capa.db'));
    db.upsertProject({ id: 'p', path: projectPath });

    const skills = [
      { id: 'broken', type: 'local' as const, def: { path: 'missing' } },
      ...['b', 'c'].map((id) => ({ id, type: 'inline' as const, def: { content: `# ${id}` } })),
    ];
    const ctx = {
      projectPath,
      projectId: 'p',
      resolvedProviders: ['claude-code', 'cursor'],
      capabilitiesToUse: { providers: ['claude-code', 'cursor'], skills },
      capabilitiesFile: { path: join(projectPath, 'capabilities.yaml') },
      installErrorMode: 'warn',
      failed: 0,
      added: 0,
      skipped: 0,
      warnings: [],
      errors: [],
      resolvedRepos: new Map(),
      db,
      settings: {},
    } as unknown as InstallCtx;
    const task = { output: '', title: '' };
    try {
      await validateInstallPathsTask().task(ctx, task as never);
      await installSkillsTask().task(ctx, task as never);
    } finally {
      db.close();
      try {
        rmSync(dbDir, { recursive: true, force: true });
      } catch {}
    }

    expect(ctx.failures!.some((m) => m.startsWith('Skill "broken" failed'))).toBe(true);
    // The blocked root, plus each of the three skills once.
    expect(ctx.failed).toBe(4);
    expect(task.title).toBe('Installing skills — 3 of 3 failed');
  });
});
