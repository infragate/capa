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

describe('wrap session file across processes', () => {
  it('keeps every entry when several wraps register at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capa-wrap-sessions-race-'));
    const mod = join(import.meta.dir, '..', 'session-file.ts').split('\\').join('/');
    try {
      // Fake pids with this (live) test process as watcher, so entries count as live.
      const script = (worker: number) => `
        const { writeWrapSession } = await import(${JSON.stringify(mod)});
        for (let i = 0; i < 10; i++) {
          writeWrapSession(${JSON.stringify(dir)}, {
            pid: ${900_000 + worker * 100} + i,
            watchPid: ${process.pid},
            realProjectPath: ${JSON.stringify(dir)},
            workspacePath: ${JSON.stringify(dir)},
          });
        }`;
      const procs = Array.from({ length: 6 }, (_, w) =>
        Bun.spawn([process.execPath, '-e', script(w)], { stdout: 'ignore', stderr: 'inherit' }),
      );
      await Promise.all(procs.map((p) => p.exited));
      const { readWrapSessions } = await import('../session-file');
      expect(readWrapSessions(dir)).toHaveLength(60);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('wrap session file lock', () => {
  const entry = (dir: string) => ({ pid: process.pid, realProjectPath: dir, workspacePath: dir });

  it('takes over a lock whose owner process is gone', async () => {
    const { writeWrapSession, readWrapSessions, wrapSessionPath } = await import('../session-file');
    const dir = mkdtempSync(join(tmpdir(), 'capa-wrap-lock-dead-'));
    try {
      const lock = `${wrapSessionPath(dir)}.lock`;
      writeFileSync(lock, '999999:crashed');
      const started = Date.now();
      expect(writeWrapSession(dir, entry(dir))).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(readWrapSessions(dir)).toHaveLength(1);
      expect(existsSync(lock)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never removes a lock a live process holds', async () => {
    const { writeWrapSession, readWrapSessions, wrapSessionPath } = await import('../session-file');
    const dir = mkdtempSync(join(tmpdir(), 'capa-wrap-lock-live-'));
    try {
      const lock = `${wrapSessionPath(dir)}.lock`;
      writeFileSync(lock, `${process.pid}:someone-else`);
      expect(writeWrapSession(dir, entry(dir))).toBe(true);
      expect(readWrapSessions(dir)).toHaveLength(1);
      expect(readFileSync(lock, 'utf8')).toBe(`${process.pid}:someone-else`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
