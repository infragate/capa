import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "fs";
import { join, win32 } from "path";
import { tmpdir } from "os";
import {
	assertCapaOwnedInstallPath,
	assertInsideProjectRoot,
	blockedInstallRoots,
	isCapaOwnedInstallPath,
	resolveInstallDest,
	sameRealPath,
} from "../install-path-guard";

describe("install-path-guard", () => {
	let projectDir: string;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "capa-install-guard-"));
		mkdirSync(join(projectDir, ".cursor"), { recursive: true });
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("allows writes under real provider directories", () => {
		mkdirSync(join(projectDir, ".cursor", "skills"), { recursive: true });
		expect(() =>
			assertCapaOwnedInstallPath(
				projectDir,
				join(projectDir, ".cursor", "skills", "demo"),
			),
		).not.toThrow();
	});

	/** A folder link that works without admin rights on Windows (a junction). */
	function linkDir(target: string, path: string) {
		symlinkSync(target, path, "junction");
	}

	it("follows a folder link that stays inside the project, to the real path", () => {
		mkdirSync(join(projectDir, "skills"), { recursive: true });
		linkDir(join(projectDir, "skills"), join(projectDir, ".cursor", "skills"));
		const real = resolveInstallDest(projectDir, join(projectDir, ".cursor", "skills", "demo"));
		expect(sameRealPath(real, join(realpathSync(projectDir), "skills", "demo"))).toBe(true);
		expect(isCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "demo"))).toBe(true);
		expect(blockedInstallRoots(projectDir, ["cursor"])).toEqual([]);
	});

	it("refuses a folder link that leaves the project", () => {
		const outside = mkdtempSync(join(tmpdir(), "capa-install-guard-out-"));
		try {
			linkDir(outside, join(projectDir, ".cursor", "skills"));
			expect(() =>
				assertCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "demo")),
			).toThrow(/outside this project/);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("refuses a link that points nowhere", () => {
		mkdirSync(join(projectDir, "gone"));
		linkDir(join(projectDir, "gone"), join(projectDir, ".cursor", "skills"));
		rmSync(join(projectDir, "gone"), { recursive: true });
		expect(() =>
			assertCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "demo")),
		).toThrow(/points nowhere/);
	});

	it("refuses links to the project root and into .git", () => {
		mkdirSync(join(projectDir, ".git", "hooks"), { recursive: true });
		linkDir(join(projectDir, ".git", "hooks"), join(projectDir, ".cursor", "skills"));
		expect(() =>
			assertCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "demo")),
		).toThrow(/into .git/);
		mkdirSync(join(projectDir, ".claude"));
		linkDir(projectDir, join(projectDir, ".claude", "skills"));
		expect(() =>
			assertCapaOwnedInstallPath(projectDir, join(projectDir, ".claude", "skills", "demo")),
		).toThrow(/project root/);
	});

	it("refuses a nested link whose target leaves the project", () => {
		const outside = mkdtempSync(join(tmpdir(), "capa-install-guard-out-"));
		try {
			mkdirSync(join(projectDir, "shared"));
			linkDir(outside, join(projectDir, "shared", "away"));
			linkDir(join(projectDir, "shared"), join(projectDir, ".cursor", "skills"));
			expect(() =>
				assertCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "away", "demo")),
			).toThrow(/outside this project/);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("reports every blocked root, not just the first", () => {
		const outside = mkdtempSync(join(tmpdir(), "capa-install-guard-out-"));
		try {
			mkdirSync(join(projectDir, ".claude"));
			linkDir(outside, join(projectDir, ".cursor", "skills"));
			linkDir(outside, join(projectDir, ".claude", "skills"));
			const rels = blockedInstallRoots(projectDir, ["cursor", "claude-code"]).map((b) => b.rel);
			expect(rels).toContain(".cursor/skills");
			expect(rels).toContain(".claude/skills");
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("isCapaOwnedInstallPath returns false through a link that leaves the project", () => {
		const outside = mkdtempSync(join(tmpdir(), "capa-install-guard-out-"));
		try {
			linkDir(outside, join(projectDir, ".cursor", "skills"));
			expect(isCapaOwnedInstallPath(projectDir, join(projectDir, ".cursor", "skills", "demo"))).toBe(false);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("isCapaOwnedInstallPath returns true for real provider directories", () => {
		mkdirSync(join(projectDir, ".cursor", "skills"), { recursive: true });
		expect(
			isCapaOwnedInstallPath(
				projectDir,
				join(projectDir, ".cursor", "skills", "demo"),
			),
		).toBe(true);
	});

	it("allows paths that do not exist yet when parents are safe", () => {
		expect(() =>
			assertCapaOwnedInstallPath(
				projectDir,
				join(projectDir, ".cursor", "skills", "new-skill"),
			),
		).not.toThrow();
		expect(existsSync(join(projectDir, ".cursor", "skills"))).toBe(false);
	});

	it("treats a name starting with two dots as inside, but not .. itself", () => {
		expect(assertInsideProjectRoot(projectDir, join(projectDir, "..cache", "x"))).toBe(
			"..cache/x",
		);
		expect(() => assertInsideProjectRoot(projectDir, join(projectDir, ".."))).toThrow(
			/outside the project root/i,
		);
		expect(() =>
			assertInsideProjectRoot(projectDir, join(projectDir, "..", "x")),
		).toThrow(/outside the project root/i);
	});

	it("rejects cross-drive destinations on Windows paths", () => {
		const ops = {
			resolve: win32.resolve,
			relative: win32.relative,
			isAbsolute: win32.isAbsolute,
			parse: win32.parse,
			sep: win32.sep,
		};
		expect(() =>
			assertInsideProjectRoot("C:\\capa\\project", "D:\\outside\\file.md", ops),
		).toThrow(/outside the project root/i);
	});
});
