import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ApplyProjectResult } from "../../cli/commands/install-tasks/apply";
import { CapaDatabase } from "../../db/database";
import { LockfileBuilder, saveLockfile } from "../../shared/lockfile";
import type { Lockfile } from "../../types/lockfile";
import type { Capabilities } from "../../types/capabilities";
import { type ApplyResult, ApplyRunner, dispatchApply } from "../apply-runner";
import { CONFIRM_SURFACE_HEADER } from "../capabilities-route-helpers";
import { parseCapabilitiesText } from "../../shared/capabilities";
import {
	collectExecutableSurface,
	fingerprintExecutableSurface,
	writeConfirmedFingerprint,
} from "../../shared/executable-surface";

const PROJECT_ID = "apply-runner-test";

function capsYaml(opts: { skill?: string; server?: boolean; blocked?: boolean; stop?: boolean } = {}): string {
	const lines = ["providers:", "  - cursor"];
	if (opts.blocked || opts.stop) lines.push("options:");
	if (opts.stop) lines.push("  onInstallError: stop");
	if (opts.blocked) {
		lines.push("  security:", "    blockedPhrases:", "      - forbidden-words");
	}
	lines.push("skills:");
	if (opts.skill) {
		lines.push(
			"  - id: greeter",
			"    type: inline",
			"    def:",
			"      content: |",
			"        ---",
			"        name: greeter",
			"        description: Says hi",
			"        ---",
			`        ${opts.skill}`,
		);
	} else {
		lines[lines.length - 1] = "skills: []";
	}
	if (opts.server) {
		lines.push(
			"servers:",
			"  - id: echo",
			"    type: mcp",
			"    def:",
			"      cmd: node",
			"      args: [echo.js]",
		);
	}
	return `${lines.join("\n")}\n`;
}

describe("ApplyRunner (Web UI saves applied to the project, #375)", () => {
	let home: string;
	let projectPath: string;
	let db: CapaDatabase;
	let events: Array<{ event: string; data: any }>;
	let configureCalls: Capabilities[];
	let configureReply: () => Record<string, unknown>;
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

	function runner(apply?: ConstructorParameters<typeof ApplyRunner>[0]["apply"]) {
		return new ApplyRunner({
			db,
			serverUrl: () => "http://127.0.0.1:5912",
			configure: async (_id, caps) => {
				configureCalls.push(caps);
				return configureReply();
			},
			emit: (_id, event, data) => events.push({ event, data }),
			apply,
		});
	}

	function done(): ApplyResult[] {
		return events.filter((e) => e.event === "apply-done").map((e) => e.data);
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "capa-apply-"));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		projectPath = join(home, "project");
		mkdirSync(projectPath, { recursive: true });
		db = new CapaDatabase(join(home, "capa.db"));
		db.upsertProject({ id: PROJECT_ID, path: projectPath });
		events = [];
		configureCalls = [];
		configureReply = () => ({ success: true, needsCredentials: false, toolValidation: [] });
	});

	/** Confirm what the file would run, as the UI dialog or `capa install` does. */
	function confirmSurface(yaml: string) {
		const surface = collectExecutableSurface(parseCapabilitiesText(yaml, "yaml"));
		writeConfirmedFingerprint(PROJECT_ID, fingerprintExecutableSurface(surface));
	}

	afterEach(() => {
		db.close();
		// Assigning undefined would store the string "undefined".
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			// Windows can keep SQLite WAL/SHM locked briefly after close().
			rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		} catch {}
	});

	function wrapRunner() {
		return new ApplyRunner({
			db,
			serverUrl: () => "http://127.0.0.1:5912",
			configure: async (_id, caps) => {
				configureCalls.push(caps);
				return configureReply();
			},
			emit: (_id, event, data) => events.push({ event, data }),
			wrapProviders: async () => ["claude-code"],
		});
	}

	it("writes nothing into a project used only through capa wrap, but still validates", async () => {
		const yaml = capsYaml({ skill: "Hello there." });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		const r = wrapRunner();
		r.schedule(PROJECT_ID, { force: true });
		await r.whenIdle(PROJECT_ID);

		const [result] = done();
		expect(result.errors).toEqual([]);
		expect(result.ok).toBe(true);
		expect(existsSync(join(projectPath, ".cursor"))).toBe(false);
		expect(configureCalls).toHaveLength(1);
		expect(result.notices.join(" ")).toContain("capa wrap");
		// Nothing is waiting to be installed into the real tree, so not pending.
		const res = await dispatchApply(r, db, `/api/projects/${PROJECT_ID}/apply`, "GET");
		expect((await res!.json()).pending).toBe(false);
		expect(db.getProjectInstallState(PROJECT_ID)).toBeFalsy();

		// Once capa has installed into the real tree, applies write there again.
		db.addManagedFile(PROJECT_ID, join(projectPath, ".cursor", "skills", "old"));
		r.schedule(PROJECT_ID, { force: true });
		await r.whenIdle(PROJECT_ID);
		expect(existsSync(join(projectPath, ".cursor", "skills", "greeter", "SKILL.md"))).toBe(true);
	});

	it("treats a recorded real install (even MCP-only, no managed files) as not wrap-only", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml({ skill: "Hi." }));
		confirmSurface(capsYaml({ skill: "Hi." }));
		const r = wrapRunner();
		expect(await r.isWrapOnly(PROJECT_ID, projectPath)).toBe(true);
		db.setProjectInstallState(PROJECT_ID, {
			fingerprint: "x",
			capaVersion: "test",
			installedAt: Date.now(),
			completed: true,
			failed: 0,
			errors: [],
			counts: { skills: 0, plugins: 0, servers: 0, hooks: 0 },
		} as never);
		expect(await r.isWrapOnly(PROJECT_ID, projectPath)).toBe(false);
	});

	it("checks a providerless wrap-only project as the wrapped agent, storing nothing", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), "skills: []\n");
		const r = wrapRunner();
		r.schedule(PROJECT_ID, { force: true });
		await r.whenIdle(PROJECT_ID);
		const [result] = done();
		expect(result.errors).toEqual([]);
		expect(result.ok).toBe(true);
		expect(configureCalls).toHaveLength(1);
		expect(db.getProjectProviders(PROJECT_ID)).toEqual([]);
		expect(existsSync(join(projectPath, ".claude"))).toBe(false);
	});

	it("reports failed tool validation for a wrap-only project", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml());
		configureReply = () => ({ success: true, toolValidation: [{ toolId: "t", success: false }] });
		const r = wrapRunner();
		r.schedule(PROJECT_ID, { force: true });
		await r.whenIdle(PROJECT_ID);
		const [result] = done();
		expect(result.ok).toBe(false);
		expect(result.failed).toBe(1);
		expect(result.warnings.join("\n")).toContain("failed validation");
	});

	it("keeps the new-session notice alongside the wrap notice", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml());
		const r = wrapRunner();
		r.schedule(PROJECT_ID, { force: true });
		await r.whenIdle(PROJECT_ID);
		const yaml = capsYaml({ server: true });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		const notices = done()[1].notices.join(" ");
		expect(notices).toContain("capa wrap");
		expect(notices).toContain("Start a new agent session");
		expect(existsSync(join(projectPath, ".cursor"))).toBe(false);
	});

	it("materializes a saved skill and server in the real project tree", async () => {
		const yaml = capsYaml({ skill: "Hello there.", server: true });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		const r = runner();
		const applyId = r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);

		const [result] = done();
		expect(result.applyId).toBe(applyId);
		expect(result.errors).toEqual([]);
		expect(result.ok).toBe(true);
		expect(readFileSync(join(projectPath, ".cursor", "skills", "greeter", "SKILL.md"), "utf8")).toContain(
			"Hello there.",
		);
		const mcp = JSON.parse(readFileSync(join(projectPath, ".cursor", "mcp.json"), "utf8"));
		expect(JSON.stringify(mcp)).toContain(`/${PROJECT_ID}/mcp`);
		// First apply probes, with the authored providers.
		expect(configureCalls).toHaveLength(1);
		expect(configureCalls[0].providers).toEqual(["cursor"]);
		expect(events.some((e) => e.event === "apply-progress")).toBe(true);
		// The editor has to reload to see the new capa MCP entry.
		expect(result.notices.join(" ")).toContain("Reload Cursor");
		// Recorded for `capa status`, so the project no longer shows as pending.
		const res = await dispatchApply(r, db, `/api/projects/${PROJECT_ID}/apply`, "GET");
		expect((await res!.json()).pending).toBe(false);
	});

	it("lists a blocked skills folder once, as a setup problem with no Retry", async () => {
		const yaml = capsYaml({ skill: "Hello there." });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		const outside = mkdtempSync(join(tmpdir(), "capa-apply-outside-"));
		mkdirSync(join(projectPath, ".cursor"));
		symlinkSync(outside, join(projectPath, ".cursor", "skills"), "junction");
		try {
			const r = runner();
			r.schedule(PROJECT_ID);
			await r.whenIdle(PROJECT_ID);

			const [result] = done();
			expect(result.ok).toBe(false);
			expect(result.setup.some((m) => m.includes("outside this project"))).toBe(true);
			// Retry can't fix the layout: none of it is a run error.
			expect(result.errors).toEqual([]);
			const shown = [...result.setup, ...result.errors, ...result.warnings];
			expect(new Set(shown).size).toBe(shown.length);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("keeps a blocked folder a setup problem when stop mode ends the run on it", async () => {
		const yaml = capsYaml({ skill: "Hello there.", stop: true });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		const outside = mkdtempSync(join(tmpdir(), "capa-apply-outside-"));
		mkdirSync(join(projectPath, ".cursor"));
		symlinkSync(outside, join(projectPath, ".cursor", "skills"), "junction");
		try {
			const r = runner();
			r.schedule(PROJECT_ID);
			await r.whenIdle(PROJECT_ID);

			const [result] = done();
			expect(result.completed).toBe(false);
			expect(result.setup.some((m) => m.includes("outside this project"))).toBe(true);
			expect(result.errors).toEqual([]);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("installs through a skills folder linked inside the project", async () => {
		const yaml = capsYaml({ skill: "Hello there." });
		writeFileSync(join(projectPath, "capabilities.yaml"), yaml);
		confirmSurface(yaml);
		mkdirSync(join(projectPath, "skills"));
		mkdirSync(join(projectPath, ".cursor"));
		symlinkSync(join(projectPath, "skills"), join(projectPath, ".cursor", "skills"), "junction");
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);

		const [result] = done();
		expect(result.setup).toEqual([]);
		expect(result.errors).toEqual([]);
		expect(readdirSync(join(projectPath, "skills")).length).toBe(1);
	});

	it("keeps the lockfile in sync: drops the pin of a skill that is gone", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml({ skill: "Hello there." }));
		const stale = new LockfileBuilder({
			version: 1,
			generator: "capa@test",
			generatedAt: new Date(0).toISOString(),
			skills: [
				{
					id: "removed-skill",
					source: "github",
					repo: "acme/skills",
					skillName: "removed-skill",
					requestedVersion: null,
					requestedRef: null,
					resolvedRef: "0123456789abcdef0123456789abcdef01234567",
					resolvedVersion: null,
				},
			],
			plugins: [],
		} as unknown as Lockfile).build();
		await saveLockfile(projectPath, stale);
		const lockPath = join(projectPath, "capabilities.lock");
		expect(readFileSync(lockPath, "utf8")).toContain("removed-skill");

		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(done()[0].ok).toBe(true);
		expect(existsSync(lockPath)).toBe(false);
	});

	it("prunes a removed skill and skips the probes when only skills changed", async () => {
		const file = join(projectPath, "capabilities.yaml");
		writeFileSync(file, capsYaml({ skill: "Hello there." }));
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		const skillDir = join(projectPath, ".cursor", "skills", "greeter");
		expect(existsSync(skillDir)).toBe(true);

		writeFileSync(file, capsYaml());
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(done()[1].ok).toBe(true);
		expect(existsSync(skillDir)).toBe(false);
		expect(configureCalls).toHaveLength(1);

		// A manual Apply / Retry validates tools again.
		await dispatchApply(r, db, `/api/projects/${PROJECT_ID}/apply`, "POST");
		await r.whenIdle(PROJECT_ID);
		expect(configureCalls).toHaveLength(2);
	});

	it("reports a blocked phrase as a failed apply and keeps serving", async () => {
		const file = join(projectPath, "capabilities.yaml");
		writeFileSync(file, capsYaml({ skill: "Say forbidden-words now.", blocked: true }));
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		const [blocked] = done();
		expect(blocked.ok).toBe(false);
		expect(blocked.completed).toBe(false);
		expect(blocked.errors.join("\n")).toContain("forbidden-words");
		expect(existsSync(join(projectPath, ".cursor", "skills", "greeter"))).toBe(false);

		writeFileSync(file, capsYaml({ skill: "Say hi now.", blocked: true }));
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(done()[1].ok).toBe(true);
	});

	it("collapses saves made during a run into one follow-up run", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml());
		let calls = 0;
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const r = runner(async (_id, opts) => {
			calls++;
			if (calls === 1) await gate;
			return {
				completed: true,
				isWrapInstall: false,
				ctx: {
					added: 0,
					failed: 0,
					skipped: 0,
					warnings: [],
					errors: [],
					failures: [],
					capabilitiesToUse: opts.capabilities,
				},
			} as unknown as ApplyProjectResult;
		});
		const first = r.schedule(PROJECT_ID);
		const second = r.schedule(PROJECT_ID);
		const third = r.schedule(PROJECT_ID);
		expect(second).not.toBe(first);
		expect(third).toBe(second);
		expect(r.status(PROJECT_ID)).toMatchObject({ running: true, queued: true });
		release();
		await r.whenIdle(PROJECT_ID);
		expect(calls).toBe(2);
		expect(done().map((d) => d.applyId)).toEqual([first, second]);
	});

	it("turns a crash into apply-done ok:false", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml());
		const r = runner(async () => {
			throw new Error("disk on fire");
		});
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(done()[0]).toMatchObject({ ok: false, completed: false, errors: ["disk on fire"] });
		expect(r.status(PROJECT_ID).last?.ok).toBe(false);
	});

	it("shows an edit made outside the UI as pending until it is applied", async () => {
		const file = join(projectPath, "capabilities.yaml");
		writeFileSync(file, capsYaml());
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		writeFileSync(file, capsYaml({ skill: "Edited by hand." }));
		const res = await dispatchApply(r, db, `/api/projects/${PROJECT_ID}/apply`, "GET");
		expect((await res!.json()).pending).toBe(true);
	});
	it("refuses to apply commands nobody confirmed", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml({ server: true }));
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(done()[0]).toMatchObject({ ok: false, completed: false });
		expect(done()[0].errors[0]).toContain("haven't been confirmed");
		expect(existsSync(join(projectPath, ".cursor"))).toBe(false);
		expect(configureCalls).toHaveLength(0);
	});

	it("asks for confirmation on Apply / Retry before running new commands", async () => {
		writeFileSync(join(projectPath, "capabilities.yaml"), capsYaml({ server: true }));
		const r = runner();
		const url = `/api/projects/${PROJECT_ID}/apply`;
		const refused = await dispatchApply(r, db, url, "POST", new Request(`http://x${url}`, { method: "POST" }));
		expect(refused!.status).toBe(409);
		const body = await refused!.json();
		expect(body.needsConfirmation).toBe(true);
		expect(body.surface).toContain("echo.js");
		expect(r.status(PROJECT_ID).running).toBe(false);

		const ok = await dispatchApply(
			r,
			db,
			url,
			"POST",
			new Request(`http://x${url}`, {
				method: "POST",
				headers: { [CONFIRM_SURFACE_HEADER]: body.fingerprint },
			}),
		);
		expect(ok!.status).toBe(200);
		await r.whenIdle(PROJECT_ID);
		expect(done()[0].errors).toEqual([]);
	});

	it("keeps validating on later saves until a failed validation passes", async () => {
		const file = join(projectPath, "capabilities.yaml");
		writeFileSync(file, capsYaml({ skill: "One." }));
		configureReply = () => ({ success: true, toolValidation: [{ toolId: "t", success: false }] });
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(configureCalls).toHaveLength(1);

		// Only a skill changes, but the last validation failed: probe again.
		configureReply = () => ({ success: true, toolValidation: [{ toolId: "t", success: true }] });
		writeFileSync(file, capsYaml({ skill: "Two." }));
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(configureCalls).toHaveLength(2);

		// Now it passed, so a skill-only save skips it.
		writeFileSync(file, capsYaml({ skill: "Three." }));
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(configureCalls).toHaveLength(2);
	});

	it("keeps reporting missing credentials when a later save skips configure", async () => {
		const file = join(projectPath, "capabilities.yaml");
		writeFileSync(file, capsYaml({ skill: "One." }));
		configureReply = () => ({
			success: false,
			needsCredentials: true,
			missingVariables: ["ApiToken"],
			oauth2Servers: [],
			toolValidation: [],
		});
		const r = runner();
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		writeFileSync(file, capsYaml({ skill: "Two." }));
		r.schedule(PROJECT_ID);
		await r.whenIdle(PROJECT_ID);
		expect(configureCalls).toHaveLength(1);
		expect(done()[1]).toMatchObject({ needsCredentials: true, missingVariables: ["ApiToken"] });
	});
});
