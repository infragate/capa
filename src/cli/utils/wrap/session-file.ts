import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

/**
 * Written into each wrap cache root so clean/delete can stop live sessions.
 * Several wraps of one provider share a workspace, so the file lists every
 * live session: `{ sessions: [...] }`. Older capa wrote a single session object.
 */
export const WRAP_SESSION_FILE = 'wrap-session.json';

export interface WrapSessionFile {
  pid: number;
  watchPid?: number;
  realProjectPath: string;
  workspacePath: string;
  startedAt: string;
}

export function wrapSessionPath(cachePath: string): string {
  return join(cachePath, WRAP_SESSION_FILE);
}

export function isPidRunning(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code: unknown }).code)
        : '';
    return code === 'EPERM';
  }
}

/**
 * Every recorded session that is still alive (wrap pid, or its orphaned watcher),
 * reading both the old single-object and the new list shape.
 */
export function readWrapSessions(cachePath: string): WrapSessionFile[] {
  const path = wrapSessionPath(cachePath);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const list: WrapSessionFile[] = Array.isArray(data?.sessions) ? data.sessions : [data];
    return list.filter(
      (s) =>
        s?.pid &&
        s?.realProjectPath &&
        (isPidRunning(s.pid) || (!!s.watchPid && isPidRunning(s.watchPid))),
    );
  } catch {
    return [];
  }
}

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;

/**
 * Run a read-modify-write of the session file under a cross-process lock
 * (an atomic mkdir), so wraps starting or exiting together don't drop each
 * other's entries. A lock left by a crashed process is taken over after
 * LOCK_STALE_MS; if the lock can't be had in LOCK_WAIT_MS this runs unlocked,
 * since the file only helps cleanup find sessions.
 */
function withSessionLock(cachePath: string, fn: () => void): void {
  const lock = `${wrapSessionPath(cachePath)}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  while (!held) {
    try {
      mkdirSync(lock);
      held = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') break;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // released between mkdir and stat
      }
      if (Date.now() > deadline) break;
      Bun.sleepSync(5);
    }
  }
  try {
    fn();
  } finally {
    if (held) rmSync(lock, { recursive: true, force: true });
  }
}

function saveWrapSessions(cachePath: string, sessions: WrapSessionFile[]): void {
  const path = wrapSessionPath(cachePath);
  if (sessions.length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  writeFileSync(path, JSON.stringify({ sessions }, null, 2) + '\n');
}

/** Add or replace this pid's entry, dropping entries whose pid is dead. */
export function writeWrapSession(
  cachePath: string,
  session: Omit<WrapSessionFile, 'startedAt'> & { startedAt?: string },
): boolean {
  try {
    const data: WrapSessionFile = {
      pid: session.pid,
      watchPid: session.watchPid,
      realProjectPath: resolve(session.realProjectPath),
      workspacePath: resolve(session.workspacePath),
      startedAt: session.startedAt ?? new Date().toISOString(),
    };
    withSessionLock(cachePath, () => {
      const others = readWrapSessions(cachePath).filter((s) => s.pid !== data.pid);
      saveWrapSessions(cachePath, [...others, data]);
    });
    return true;
  } catch {
    // Session file is auxiliary for clean/stop discovery; never fail wrap startup.
    return false;
  }
}

/** Remove only `pid`'s entry (default: this process); delete the file once empty. */
export function clearWrapSession(cachePath: string, pid: number = process.pid): void {
  try {
    withSessionLock(cachePath, () => {
      saveWrapSessions(cachePath, readWrapSessions(cachePath).filter((s) => s.pid !== pid));
    });
  } catch {
    // ignore
  }
}

export function pathsEqual(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
