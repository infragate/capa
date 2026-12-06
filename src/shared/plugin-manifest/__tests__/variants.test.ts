import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { detectAndParseManifest } from "../detect";
import { resolvePluginRootInString } from "../mcp-parser";
import { UI_MODULES_ARTIFACT } from "../skipped-artifacts";

/**
 * Small trees shaped like the plugin repos surveyed for #381 (Superpowers,
 * Caveman, Ponytail). Written from scratch; nothing is copied or run.
 */
describe("harness plugin variants (#381)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "capa-plugin-variants-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function write(rel: string, data: unknown): void {
		const abs = join(root, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, typeof data === "string" ? data : JSON.stringify(data));
	}

	function byHarness(providers: string[]) {
		const m = detectAndParseManifest(root, providers);
		if (!m) throw new Error("no manifest");
		const tags = (m.hookEntries ?? []).map((h) => h.targetProvider);
		return { m, tags };
	}

	it("superpowers-like: Codex `hooks: {}` means no hooks on Codex", () => {
		write(".claude-plugin/plugin.json", { name: "sp" });
		write("hooks/hooks.json", {
			hooks: {
				SessionStart: [
					{
						matcher: "startup|clear|compact",
						hooks: [
							{
								type: "command",
								command: '"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start',
							},
						],
					},
				],
			},
		});
		write(".cursor-plugin/plugin.json", {
			name: "sp",
			hooks: "./hooks/hooks-cursor.json",
		});
		write("hooks/hooks-cursor.json", {
			version: 1,
			hooks: { sessionStart: [{ command: "./hooks/run-hook.cmd session-start" }] },
		});
		write(".codex-plugin/plugin.json", { name: "sp", skills: "./skills/", hooks: {} });
		write("skills/brainstorm/SKILL.md", "---\nname: brainstorm\n---\nbody\n");

		const { m, tags } = byHarness(["claude-code", "cursor", "codex"]);
		expect(m.provider).toBe("claude");
		expect(tags.sort()).toEqual(["claude-code", "cursor"]);
	});

	it("caveman-like: inline Claude hooks, `${CURSOR_PLUGIN_ROOT}` expands, root .codex/hooks.json ignored", () => {
		write(".claude-plugin/plugin.json", {
			name: "cave",
			hooks: {
				SessionStart: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/a.js" }] }],
				UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/b.js" }] }],
			},
		});
		write(".cursor-plugin/plugin.json", { name: "cave", hooks: "./hooks/hooks-cursor.json" });
		write("hooks/hooks-cursor.json", {
			version: 1,
			hooks: {
				sessionStart: [{ command: 'node "${CURSOR_PLUGIN_ROOT}/src/hooks/cursor-start.js" cursor' }],
			},
		});
		// Codex variant with skills only; the repo's own dev hooks sit in .codex/.
		write(".codex-plugin/plugin.json", { name: "cave", skills: "./skills/" });
		write(".codex/hooks.json", {
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "git rev-parse --show-toplevel" }] }] },
		});

		const { m, tags } = byHarness(["claude-code", "cursor", "codex"]);
		expect(tags.sort()).toEqual(["claude-code", "claude-code", "cursor"]);
		expect((m.hookEntries ?? []).some((h) => h.command?.includes("rev-parse"))).toBe(false);

		const cursorHook = (m.hookEntries ?? []).find((h) => h.targetProvider === "cursor");
		expect(
			resolvePluginRootInString(cursorHook!.command!, "/home/me/.capa/plugins/p/cave", {
				shellQuote: true,
			}),
		).toBe('node "/home/me/.capa/plugins/p/cave/src/hooks/cursor-start.js" cursor');
	});

	it("ponytail-like: shared Claude/Codex hooks file, UI modules reported", () => {
		write(".claude-plugin/plugin.json", {
			name: "pony",
			hooks: ["./hooks/claude-codex-hooks.json", "./hooks/claude-band.json"],
		});
		write("hooks/claude-codex-hooks.json", {
			hooks: {
				SessionStart: [
					{
						hooks: [
							{
								type: "command",
								command: "node -e \"require(process.env.CLAUDE_PLUGIN_ROOT + '/hooks/activate.js')\"",
							},
						],
					},
				],
			},
		});
		write("hooks/claude-band.json", { hooks: {}, modules: ["./band/register.tsx"] });
		write(".codex-plugin/plugin.json", { name: "pony", hooks: "./hooks/claude-codex-hooks.json" });
		// Installer template, not referenced by any variant manifest.
		write("hooks/cursor-hooks.json", {
			hooks: { sessionStart: [{ command: "node PONYTAIL_DIR/x.js" }] },
		});

		const { m, tags } = byHarness(["claude-code", "cursor", "codex"]);
		expect(tags.sort()).toEqual(["claude-code", "codex"]);
		expect(m.skippedArtifacts).toContain(UI_MODULES_ARTIFACT);
	});

	it("a plugin with only UI modules reports them instead of dropping them silently", () => {
		write(".claude-plugin/plugin.json", { name: "ui-only" });
		write("hooks/hooks.json", { modules: ["./register.tsx"] });

		const { m } = byHarness(["claude-code"]);
		expect(m.hookEntries).toEqual([]);
		expect(m.skippedArtifacts).toEqual([UI_MODULES_ARTIFACT]);
	});

	it("ponytail-like: one native rule per harness rules dir, context files never read", () => {
		write(".claude-plugin/plugin.json", { name: "pony" });
		write(".cursor/rules/ponytail.mdc", "---\ndescription: lazy\nalwaysApply: true\n---\nBe lazy.\n");
		write(".windsurf/rules/ponytail.md", "---\ntrigger: always_on\n---\nBe lazy.\n");
		write(".kiro/steering/ponytail.md", "---\ninclusion: always\n---\nBe lazy.\n");
		write("AGENTS.md", "# contributors\n");
		write("CLAUDE.md", "# contributors\n");

		const { m } = byHarness(["claude-code", "cursor", "windsurf"]);
		const rules = (m.ruleEntries ?? []).map((r) => ({
			id: r.id,
			providers: r.providers,
			alwaysApply: r.alwaysApply,
		}));
		expect(rules).toEqual([
			{ id: "ponytail", providers: ["cursor"], alwaysApply: true },
			{ id: "ponytail-kiro-cli", providers: ["kiro-cli"], alwaysApply: true },
			{ id: "ponytail-windsurf", providers: ["windsurf"], alwaysApply: true },
		]);
	});

	it("generic rules/ stay generic; a native dir only adds its own harness", () => {
		write(".claude-plugin/plugin.json", { name: "mixed" });
		write("rules/style.md", "Use tabs.\n");
		write(".cursor/rules/style.mdc", "---\nalwaysApply: true\n---\nUse tabs.\n");

		const { m } = byHarness(["claude-code", "cursor"]);
		expect((m.ruleEntries ?? []).map((r) => [r.id, r.providers])).toEqual([
			["style", undefined],
			["style-cursor", ["cursor"]],
		]);
	});

	it("reads a native dir with that harness's own rule extension", () => {
		write(".claude-plugin/plugin.json", { name: "cp" });
		write(".github/instructions/review.instructions.md", "Review well.\n");
		write(".github/instructions/notes.md", "Not a Copilot rule.\n");

		const { m } = byHarness(["github-copilot"]);
		expect((m.ruleEntries ?? []).map((r) => [r.id, r.providers])).toEqual([
			["review", ["github-copilot"]],
		]);
	});

	it("never gives a native rule an id another rule already has", () => {
		write(".claude-plugin/plugin.json", { name: "ids" });
		write("rules/style.md", "Use tabs.\n");
		write("rules/style-cursor.md", "Cursor style.\n");
		write(".cursor/rules/style.mdc", "Use tabs.\n");

		const { m } = byHarness(["claude-code", "cursor"]);
		expect((m.ruleEntries ?? []).map((r) => r.id).sort()).toEqual([
			"style",
			"style-cursor",
			"style-cursor-2",
		]);
	});

	it("a variant manifest's rules key is native to that harness", () => {
		write(".claude-plugin/plugin.json", { name: "v" });
		write(".cursor-plugin/plugin.json", { name: "v", rules: "./cursor-rules" });
		write("cursor-rules/only-cursor.mdc", "Cursor only.\n");

		const { m } = byHarness(["claude-code", "cursor"]);
		expect((m.ruleEntries ?? []).map((r) => [r.id, r.providers])).toEqual([
			["only-cursor", ["cursor"]],
		]);
	});

	it("reads a Codex-only plugin", () => {
		write(".codex-plugin/plugin.json", { name: "cx", hooks: "./hooks/hooks.json" });
		write("hooks/hooks.json", {
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "${PLUGIN_ROOT}/start.sh" }] }] },
		});

		const { m, tags } = byHarness(["codex"]);
		expect(m.provider).toBe("codex");
		expect(m.name).toBe("cx");
		expect(tags).toEqual(["codex"]);
		expect(resolvePluginRootInString(m.hookEntries![0].command!, "/p/cx")).toBe("/p/cx/start.sh");
	});
});
