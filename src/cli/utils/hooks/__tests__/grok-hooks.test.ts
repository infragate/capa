import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CapaDatabase } from '../../../../db/database';
import { installHooks, pruneOrphanHooks } from '..';
import { syncSystemActivityHooks } from '../../../../shared/agent-activity-sync';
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

  it('writes no Grok hook file when Cursor is active, since Grok runs .cursor/hooks.json', async () => {
    await install(['cursor', 'grok']);
    expect(existsSync(join(projectPath, '.cursor', 'hooks.json'))).toBe(true);
    expect(existsSync(join(projectPath, '.grok', 'hooks', 'capa.json'))).toBe(false);
  });

  const grokFile = () => join(projectPath, '.grok', 'hooks', 'capa.json');

  it('writes no Grok activity hooks when Cursor is active', async () => {
    await syncSystemActivityHooks({
      projectPath,
      projectId: 'p',
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      capabilities: { providers: ['cursor', 'grok'] } as never,
      providers: ['cursor', 'grok'],
      db,
      quiet: true,
    });
    expect(existsSync(join(projectPath, '.cursor', 'hooks.json'))).toBe(true);
    expect(existsSync(grokFile())).toBe(false);
  });

  it('prunes Grok hooks once Cursor is added', async () => {
    await install(['grok']);
    expect(readFileSync(grokFile(), 'utf-8')).toContain('capa:greet');
    pruneOrphanHooks(projectPath, 'p', HOOKS, ['cursor', 'grok'], db);
    expect(existsSync(grokFile()) && readFileSync(grokFile(), 'utf-8').includes('capa:greet')).toBe(false);
  });
});
