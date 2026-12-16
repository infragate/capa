import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CapaDatabase } from '../../../../../db/database';
import { LockfileBuilder } from '../../../../../shared/lockfile';
import { installOneSkill } from '../install-one-skill';
import type { Capabilities, Skill } from '../../../../../types/capabilities';

/** Agents whose skills folders link to one shared `skills/` folder in the project. */
describe('installOneSkill through in-project folder links', () => {
  let tempDir: string;
  let projectPath: string;
  let dbDir: string;
  let db: CapaDatabase;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-skill-link-'));
    projectPath = join(tempDir, 'project');
    mkdirSync(join(projectPath, 'skills'), { recursive: true });
    for (const agent of ['.claude', '.cursor']) {
      mkdirSync(join(projectPath, agent));
      // A junction on Windows: no admin rights needed.
      symlinkSync(join(projectPath, 'skills'), join(projectPath, agent, 'skills'), 'junction');
    }
    dbDir = mkdtempSync(join(tmpdir(), 'capa-skill-link-db-'));
    db = new CapaDatabase(join(dbDir, 'capa.db'));
    db.upsertProject({ id: 'proj', path: projectPath });
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    try {
      // Windows can keep SQLite WAL/SHM locked briefly after close().
      rmSync(dbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {}
  });

  const providers = ['claude-code', 'cursor'];
  function install(skill: Skill) {
    const capabilities: Capabilities = { providers, skills: [skill], servers: [], tools: [] };
    return installOneSkill(
      skill,
      projectPath,
      'proj',
      providers,
      db,
      { server: { host: '127.0.0.1', port: 5912 } },
      capabilities,
      join(projectPath, 'capabilities.yaml'),
      new LockfileBuilder(null),
      true,
      new Map(),
    );
  }

  it('installs a skill once for two agents sharing one folder, and again on the next run', async () => {
    const skill: Skill = { id: 'hello', type: 'inline', def: { content: '# Hello\n' } };
    expect(await install(skill)).toBe('installed');
    expect(readFileSync(join(projectPath, 'skills', 'hello', 'SKILL.md'), 'utf8')).toBe('# Hello\n');
    // Both agents' paths are managed, so the next run doesn't fail "not managed".
    const managed = db.getManagedFiles('proj');
    expect(managed).toContain(join(projectPath, '.claude', 'skills', 'hello'));
    expect(managed).toContain(join(projectPath, '.cursor', 'skills', 'hello'));
    expect(await install({ ...skill, def: { content: '# Hello again\n' } })).toBe('installed');
    expect(readFileSync(join(projectPath, 'skills', 'hello', 'SKILL.md'), 'utf8')).toBe('# Hello again\n');
  });

  it('leaves a local skill whose source is its destination untouched and unmanaged', async () => {
    const src = join(projectPath, 'skills', 'mine');
    mkdirSync(src);
    writeFileSync(join(src, 'SKILL.md'), '---\nname: mine\n---\n# Mine\n');
    writeFileSync(join(src, 'notes.txt'), 'keep me');
    // A row written through the link by an old capa must not make it deletable.
    db.addManagedFile('proj', join(projectPath, '.claude', 'skills', 'mine'));

    expect(await install({ id: 'mine', type: 'local', def: { path: 'skills/mine' } })).toBe('installed');

    expect(readFileSync(join(src, 'SKILL.md'), 'utf8')).toBe('---\nname: mine\n---\n# Mine\n');
    expect(readFileSync(join(src, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(db.getManagedFiles('proj').filter((m) => m.endsWith('mine'))).toEqual([]);
  });

  it('refuses a local skill whose source sits inside its destination', async () => {
    const src = join(projectPath, 'skills', 'outer', 'inner');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), '# Inner\n');
    await expect(install({ id: 'outer', type: 'local', def: { path: 'skills/outer/inner' } })).rejects.toThrow(
      /overlaps the skill's own source folder/,
    );
    expect(existsSync(join(src, 'SKILL.md'))).toBe(true);
  });

  it('does not take over a folder through a link from a row that names only the link path', async () => {
    mkdirSync(join(projectPath, 'skills', 'old'));
    writeFileSync(join(projectPath, 'skills', 'old', 'SKILL.md'), '# Old\n');
    // Rows from before capa followed links name only the link path, not where it led.
    db.addManagedFile('proj', join(projectPath, '.cursor', 'skills', 'old'));
    await expect(install({ id: 'old', type: 'inline', def: { content: '# New\n' } })).rejects.toThrow(/not managed by capa/);
    expect(readFileSync(join(projectPath, 'skills', 'old', 'SKILL.md'), 'utf8')).toBe('# Old\n');
  });

  it('does not replace a hand-written skill after a link is pointed at another folder', async () => {
    expect(await install({ id: 'hello', type: 'inline', def: { content: '# Hello\n' } })).toBe('installed');
    mkdirSync(join(projectPath, 'mine', 'hello'), { recursive: true });
    writeFileSync(join(projectPath, 'mine', 'hello', 'SKILL.md'), '# Mine\n');
    // Remove the link only (rmSync can't remove a Windows junction).
    try {
      unlinkSync(join(projectPath, '.claude', 'skills'));
    } catch {
      rmdirSync(join(projectPath, '.claude', 'skills'));
    }
    symlinkSync(join(projectPath, 'mine'), join(projectPath, '.claude', 'skills'), 'junction');

    await expect(install({ id: 'hello', type: 'inline', def: { content: '# Again\n' } })).rejects.toThrow(/not managed by capa/);
    expect(readFileSync(join(projectPath, 'mine', 'hello', 'SKILL.md'), 'utf8')).toBe('# Mine\n');
  });

  it('still refuses to overwrite a hand-written skill in the shared folder', async () => {
    mkdirSync(join(projectPath, 'skills', 'handmade'));
    writeFileSync(join(projectPath, 'skills', 'handmade', 'SKILL.md'), '# Mine\n');
    await expect(install({ id: 'handmade', type: 'inline', def: { content: '# Theirs\n' } })).rejects.toThrow(
      /not managed by capa/,
    );
    expect(readFileSync(join(projectPath, 'skills', 'handmade', 'SKILL.md'), 'utf8')).toBe('# Mine\n');
  });
});
