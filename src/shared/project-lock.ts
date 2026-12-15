import {
	mkdirSync,
	openSync,
	closeSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from "fs";
import { join } from "path";
import { getCapaDir } from "./config";

/** A lock older than this is left over from a crash, whoever holds it. */
const STALE_MS = 10 * 60 * 1000;
const POLL_MS = 200;

export type LockOwner = "cli" | "server";

interface LockFile {
	pid: number;
	by: LockOwner;
	startedAt: number;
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

function readLock(path: string): LockFile | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as LockFile;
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

function isStale(path: string, lock: LockFile | null): boolean {
	if (!lock) {
		// Unreadable: a holder that crashed mid-write, or one writing right now.
		try {
			return Date.now() - statSync(path).mtimeMs > 5_000;
		} catch {
			return true;
		}
	}
	return Date.now() - lock.startedAt > STALE_MS || !pidAlive(lock.pid);
}

function tryAcquire(path: string, owner: LockOwner): boolean {
	let fd: number;
	try {
		// `wx` fails when the file exists: atomic on macOS, Linux and Windows.
		fd = openSync(path, "wx");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	}
	try {
		const body: LockFile = {
			pid: process.pid,
			by: owner,
			startedAt: Date.now(),
		};
		writeSync(fd, JSON.stringify(body));
	} finally {
		closeSync(fd);
	}
	return true;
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
	const deadline = Date.now() + opts.waitMs;
	let notified = false;
	while (!tryAcquire(path, owner)) {
		const held = readLock(path);
		if (isStale(path, held)) {
			rmSync(path, { force: true });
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
		// Only remove our own lock: a stale-reclaim by someone else may have replaced it.
		if (readLock(path)?.pid === process.pid) rmSync(path, { force: true });
	}
}
