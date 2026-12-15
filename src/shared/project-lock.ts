import { randomUUID } from "crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from "fs";
import { join } from "path";
import { getCapaDir } from "./config";

const POLL_MS = 200;
/** An unreadable lock or reclaim guard this old was left by a crash mid-write. */
const HALF_WRITTEN_MS = 5_000;

export type LockOwner = "cli" | "server";

interface LockFile {
	pid: number;
	by: LockOwner;
	startedAt: number;
	/** Unique per acquisition, so a holder only ever removes its own lock. */
	token: string;
}

export class ProjectLockTimeoutError extends Error {
	constructor(
		public readonly holder: LockOwner | null,
		message: string,
	) {
		super(message);
		this.name = "ProjectLockTimeoutError";
	}
}

export function projectLockPath(projectId: string): string {
	return join(getCapaDir(), "locks", `${projectId}.lock`);
}

function readRaw(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function parseLock(raw: string | null): LockFile | null {
	if (raw === null) return null;
	try {
		return JSON.parse(raw) as LockFile;
	} catch {
		return null;
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM: the process exists but belongs to someone else.
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function olderThan(path: string, ms: number): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > ms;
	} catch {
		return true;
	}
}

/**
 * Left behind by a holder that is gone. A live holder keeps its lock however
 * long it runs: an install has no time limit, so age alone never frees it.
 */
function isStale(path: string, lock: LockFile | null): boolean {
	if (!lock) return olderThan(path, HALF_WRITTEN_MS);
	return !pidAlive(lock.pid);
}

/** Create `path` with `body`, failing when it exists (`wx`: atomic on macOS, Linux and Windows). */
function tryCreate(path: string, body: string): boolean {
	let fd: number;
	try {
		fd = openSync(path, "wx");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	}
	try {
		writeSync(fd, body);
	} finally {
		closeSync(fd);
	}
	return true;
}

/**
 * Remove the stale lock we read as `observed`, and only that one: under a
 * reclaim guard, check the file still holds exactly what we judged stale, so
 * a lock another waiter acquired in the meantime is never deleted.
 */
function reclaimIfStale(path: string, observed: string | null): void {
	const guard = `${path}.reclaim`;
	if (!tryCreate(guard, String(process.pid))) {
		// ponytail: a guard orphaned by a crash is dropped after 5 s; two waiters
		// racing on that rare cleanup could both reclaim. A real lease would close it.
		if (olderThan(guard, HALF_WRITTEN_MS)) rmSync(guard, { force: true });
		return;
	}
	try {
		const raw = readRaw(path);
		if (raw === observed && isStale(path, parseLock(raw))) {
			rmSync(path, { force: true });
		}
	} finally {
		rmSync(guard, { force: true });
	}
}

/**
 * Run `fn` while holding the project's apply lock, so `capa install`, wrap
 * re-apply and the server's UI apply never write provider files,
 * `capabilities.lock` or managed-file rows for one project at the same time.
 * Waits up to `waitMs` for another holder (calling `onWait` once), then throws
 * {@link ProjectLockTimeoutError}.
 */
export async function withProjectLock<T>(
	projectId: string,
	owner: LockOwner,
	fn: () => Promise<T>,
	opts: { waitMs: number; onWait?: (holder: LockOwner | null) => void },
): Promise<T> {
	const path = projectLockPath(projectId);
	mkdirSync(join(getCapaDir(), "locks"), { recursive: true });
	const token = randomUUID();
	const body: LockFile = {
		pid: process.pid,
		by: owner,
		startedAt: Date.now(),
		token,
	};
	const deadline = Date.now() + opts.waitMs;
	let notified = false;
	while (!tryCreate(path, JSON.stringify(body))) {
		const raw = readRaw(path);
		const held = parseLock(raw);
		if (isStale(path, held)) {
			reclaimIfStale(path, raw);
			// Lets a waiter that holds the reclaim guard finish.
			await new Promise((r) => setTimeout(r, 10));
			continue;
		}
		if (Date.now() >= deadline) {
			throw new ProjectLockTimeoutError(
				held?.by ?? null,
				held?.by === "server"
					? "The capa Web UI is applying changes to this project. Try again in a moment."
					: "Another capa install is running for this project. Try again in a moment.",
			);
		}
		if (!notified) {
			notified = true;
			opts.onWait?.(held?.by ?? null);
		}
		await new Promise((r) => setTimeout(r, POLL_MS));
	}
	try {
		return await fn();
	} finally {
		if (parseLock(readRaw(path))?.token === token) rmSync(path, { force: true });
	}
}
