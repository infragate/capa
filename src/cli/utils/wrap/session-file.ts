import { randomUUID } from 'crypto';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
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
 * Run a read-modify-write of the session file under a cross-process lock, so
 * wraps starting or exiting together don't drop each other's entries. The lock
 * is a file created exclusively, holding `<pid>:<token>`. It is taken over only
 * when its owner process is gone, and released only by its owner. If it can't
 * be had in LOCK_WAIT_MS this runs unlocked: the file only helps cleanup find
 * sessions, so a slow lock must never block wrap.
 */
function withSessionLock(cachePath: string, fn: () => void): void {
  const lock = `${wrapSessionPath(cachePath)}.lock`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() <= deadline) {
    try {
      writeFileSync(lock, token, { flag: 'wx' });
      held = true;
      break;
    } catch (error) {
      // Windows reports a file being deleted by another process as EPERM.
      if (!BUSY_CODES.has((error as NodeJS.ErrnoException).code ?? '')) break;
    }
    // ponytail: two processes can both see the same dead owner; the second
    // unlink could then remove the first one's fresh lock. Needs a crash plus
    // two wraps in the same few ms; rename-and-verify if that ever matters.
    if (ownerIsGone(lock)) {
      try {
        unlinkSync(lock);
      } catch {
        // someone else took it over or released it
      }
    }
    Bun.sleepSync(5);
  }
  try {
    fn();
  } finally {
    if (held) {
      try {
        if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
      } catch {
        // already gone
      }
    }
  }
}

const BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/** True when the lock's owner process has exited (or, unreadable, it is very old). */
function ownerIsGone(lock: string): boolean {
  try {
    const pid = Number(readFileSync(lock, 'utf8').split(':')[0]);
    if (pid > 0) return !isPidRunning(pid);
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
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
