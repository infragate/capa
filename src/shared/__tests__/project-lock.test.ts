import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
	ProjectLockTimeoutError,
	projectLockPath,
	withProjectLock,
} from "../project-lock";

describe("withProjectLock", () => {
	let home: string;
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "capa-lock-"));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
	});

	afterEach(() => {
		// Assigning undefined would store the string "undefined".
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});

	function plantLock(body: object): string {
		const path = projectLockPath("p1");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(body));
		return path;
	}

	it("serializes two holders of the same project", async () => {
		const order: string[] = [];
		let releaseFirst!: () => void;
		const first = withProjectLock(
			"p1",
			"server",
			async () => {
				order.push("first:start");
				await new Promise<void>((r) => {
					releaseFirst = r;
				});
				order.push("first:end");
			},
			{ waitMs: 5_000 },
		);
		await new Promise((r) => setTimeout(r, 20));
		let waited = false;
		const second = withProjectLock(
			"p1",
			"cli",
			async () => {
				order.push("second");
			},
			{ waitMs: 5_000, onWait: () => (waited = true) },
		);
		await new Promise((r) => setTimeout(r, 50));
		releaseFirst();
		await Promise.all([first, second]);
		expect(order).toEqual(["first:start", "first:end", "second"]);
		expect(waited).toBe(true);
		expect(existsSync(projectLockPath("p1"))).toBe(false);
	});

	it("does not block a different project", async () => {
		await withProjectLock(
			"p1",
			"server",
			() => withProjectLock("p2", "cli", async () => "ok", { waitMs: 0 }),
			{ waitMs: 0 },
		);
	});

	it("releases the lock when the work throws", async () => {
		await expect(
			withProjectLock("p1", "cli", async () => {
				throw new Error("boom");
			}, { waitMs: 0 }),
		).rejects.toThrow("boom");
		expect(existsSync(projectLockPath("p1"))).toBe(false);
	});

	it("reclaims a lock whose process is gone", async () => {
		// A pid far above any real one on macOS, Linux or Windows.
		plantLock({ pid: 2_000_000_000, by: "cli", startedAt: Date.now() });
		expect(await withProjectLock("p1", "server", async () => "ran", { waitMs: 0 })).toBe("ran");
	});

	it("reclaims a lock older than ten minutes even if its process is alive", async () => {
		plantLock({ pid: process.pid, by: "cli", startedAt: Date.now() - 11 * 60 * 1000 });
		expect(await withProjectLock("p1", "server", async () => "ran", { waitMs: 0 })).toBe("ran");
	});

	it("gives up after waitMs and names who holds it", async () => {
		plantLock({ pid: process.pid, by: "server", startedAt: Date.now() });
		const err = await withProjectLock("p1", "cli", async () => "ran", { waitMs: 50 }).catch(
			(e) => e,
		);
		expect(err).toBeInstanceOf(ProjectLockTimeoutError);
		expect(err.holder).toBe("server");
		expect(err.message).toContain("Web UI is applying changes");
	});
});
