import { existsSync } from "fs";
import { join } from "path";
import type { ProviderIntegration } from "../../../types/providers";
import { grokHome } from "../paths";

// Grok Build Terminal UI (the `grok` CLI). Grok Build's desktop Agents Window
// reads the `.cursor/*` paths, so it is covered by the `cursor` provider.
// Docs: https://docs.grok.com/build/features/project-rules (and its sibling pages)
export const grok: ProviderIntegration = {
	id: "grok",
	displayName: "Grok Build CLI",
	// The Terminal UI reads `.agents/skills` only at user level, so
	// project skills go to its own folder.
	skillsDir: ".grok/skills",
	globalSkillsDir: join(grokHome, "skills"),
	detectInstalled: async () => existsSync(grokHome),
	mcp: {
		// Same `[mcp_servers.<name>]` table as Codex. Grok also merges `.mcp.json`,
		// `~/.claude.json` and `.cursor/mcp.json` below it. Project servers start
		// only once the folder is trusted (`/hooks-trust` or `--trust`).
		configPath: ".grok/config.toml",
		format: "toml",
		serversKey: "mcp_servers",
		serverKey: "capa",
		entryUrlKey: "url",
		supportsSubAgentEntries: false,
	},
	// AGENTS.md from the repo root down to the cwd. No `rules` entry on purpose:
	// `.grok/rules/*.md` has no path scoping, so scoped rules go to nested
	// AGENTS.md files instead.
	instructions: { filename: "AGENTS.md", hierarchical: true },
	wrap: { binary: "grok", kind: "cli" },
	hooks: {
		// `.grok/hooks/*.json` holds a Claude-style `{ "hooks": { <Event>: [...] } }`
		// map. Project hooks only run after `/hooks-trust` or `--trust`.
		// Docs: https://docs.grok.com/build/features/hooks
		storage: {
			kind: "inline-config",
			configPath: ".grok/hooks/capa.json",
			format: "json",
			hooksKey: "hooks",
			local: true,
		},
		shape: "claude",
		// Docs are silent on extra fields; Grok runs Claude settings files that carry capa `name` tags.
		supportsNameTag: true,
		// Grok runs `.cursor/hooks.json` too, so with Cursor active every hook
		// would fire twice.
		skipWhenActive: ["cursor"],
		activityCorrelation: {
			// Documented stdin: hookEventName, sessionId, cwd, workspaceRoot, toolName, toolInput.
			conversationIdFields: ["sessionId"],
			generationIdFields: [],
		},
		activityAttributes: {
			attributes: [
				{ key: "cwd", fields: ["cwd"] },
				{ key: "workspace_roots", fields: ["workspaceRoot"] },
				{ key: "hook_event_name", fields: ["hookEventName"] },
				{ key: "tool_name", fields: ["toolName"] },
			],
		},
		activityResultFields: ["tool_response", "toolResponse", "tool_output", "output", "result"],
		eventMap: {
			sessionStart: { event: "SessionStart" },
			sessionEnd: { event: "SessionEnd" },
			userPromptSubmit: { event: "UserPromptSubmit" },
			beforeTool: { event: "PreToolUse" },
			afterTool: { event: "PostToolUse" },
			afterToolFailure: { event: "PostToolUseFailure" },
			// Matchers take Claude tool names (Bash, Read, Edit), mapped by Grok.
			beforeShell: { event: "PreToolUse", matcherPrefix: "Bash" },
			afterShell: { event: "PostToolUse", matcherPrefix: "Bash" },
			afterFileEdit: { event: "PostToolUse", matcherPrefix: "Edit|Write" },
			subagentStart: { event: "SubagentStart" },
			subagentStop: { event: "SubagentStop" },
			preCompact: { event: "PreCompact" },
			stop: { event: "Stop" },
		},
	},
};
