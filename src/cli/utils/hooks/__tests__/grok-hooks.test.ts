import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CapaDatabase } from '../../../../db/database';
import { installHooks } from '..';
import type { Hook } from '../../../../types/hooks';

const HOOKS: Hook[] = [{ id: 'greet', on: 'sessionStart', type: 'command', command: 'echo hi' }];

describe('Grok Build hooks', () => {
  let tempDir: string;
  let projectPath: string;
  let db: CapaDatabase;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-grok-hooks-'));
    projectPath = join(tempDir, 'project');
    mkdirSync(projectPath);
    db = new CapaDatabase(join(tempDir, 'capa.db'));
    db.upsertProject({ id: 'p', path: projectPath });
  });

  afterEach(() => {
    db.close();
    // Windows can hold the SQLite file briefly after close.
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });

  const install = (providers: string[]) =>
    installHooks({
      projectPath,
      projectId: 'p',
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: HOOKS,
      providers,
      db,
    } as Parameters<typeof installHooks>[0]);

  it('writes a Claude-style entry to .grok/hooks/capa.json', async () => {
    const result = await install(['grok']);
    expect(result.warnings).toEqual([]);
    const file = JSON.parse(readFileSync(join(projectPath, '.grok', 'hooks', 'capa.json'), 'utf-8'));
    const entry = file.hooks.SessionStart[0].hooks[0];
    expect(entry).toMatchObject({ type: 'command', command: 'echo hi', name: 'capa:greet' });
  });

  // The Grok CLI skips .cursor/hooks.json entries unless [features] cursor_hook_entries is on.
  it('still writes Grok hooks when Cursor is active', async () => {
    await install(['cursor', 'grok']);
    expect(existsSync(join(projectPath, '.cursor', 'hooks.json'))).toBe(true);
    expect(readFileSync(join(projectPath, '.grok', 'hooks', 'capa.json'), 'utf-8')).toContain('capa:greet');
  });
});
