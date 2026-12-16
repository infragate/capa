import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  clearWrapSession,
  readWrapSessions,
  wrapSessionPath,
  writeWrapSession,
} from '../session-file';

// Live pids we can rely on: this test process and its parent.
const A = process.pid;
const B = process.ppid;
const DEAD = 99999999;

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), 'capa-wrap-session-'));
});
afterEach(() => {
  rmSync(cache, { recursive: true, force: true });
});

const session = (pid: number, watchPid?: number) => ({
  pid,
  watchPid,
  realProjectPath: '/proj',
  workspacePath: '/ws',
});

describe('wrap session file', () => {
  it('tracks two sessions on one workspace and clears only one', () => {
    expect(writeWrapSession(cache, session(A))).toBe(true);
    expect(writeWrapSession(cache, session(B))).toBe(true);
    expect(readWrapSessions(cache).map((s) => s.pid).sort()).toEqual([A, B].sort());

    clearWrapSession(cache, A);
    expect(readWrapSessions(cache).map((s) => s.pid)).toEqual([B]);

    clearWrapSession(cache, B);
    expect(existsSync(wrapSessionPath(cache))).toBe(false);
  });

  it('rewriting the same pid replaces its entry', () => {
    writeWrapSession(cache, session(A));
    writeWrapSession(cache, session(A, B));
    const list = readWrapSessions(cache);
    expect(list.length).toBe(1);
    expect(list[0]!.watchPid).toBe(B);
  });

  it('drops entries whose pid is dead', () => {
    writeFileSync(
      wrapSessionPath(cache),
      JSON.stringify({ sessions: [{ ...session(DEAD), startedAt: 'x' }] }),
    );
    writeWrapSession(cache, session(A));
    expect(readWrapSessions(cache).map((s) => s.pid)).toEqual([A]);
    expect(readFileSync(wrapSessionPath(cache), 'utf8')).not.toContain(String(DEAD));
  });

  it('keeps a dead wrap whose watcher is still alive', () => {
    writeFileSync(
      wrapSessionPath(cache),
      JSON.stringify({ sessions: [{ ...session(DEAD, A), startedAt: 'x' }] }),
    );
    expect(readWrapSessions(cache).map((s) => s.pid)).toEqual([DEAD]);
  });

  it('reads the old single-session shape', () => {
    writeFileSync(wrapSessionPath(cache), JSON.stringify({ ...session(A), startedAt: 'x' }));
    expect(readWrapSessions(cache).map((s) => s.pid)).toEqual([A]);
    writeWrapSession(cache, session(B));
    expect(readWrapSessions(cache).map((s) => s.pid).sort()).toEqual([A, B].sort());
  });
});
