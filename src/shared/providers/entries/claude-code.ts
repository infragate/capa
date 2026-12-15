import { existsSync } from "fs";
import { join } from "path";
import type { ProviderIntegration } from "../../../types/providers";
import { claudeHome } from "../paths";

export const claudeCode: ProviderIntegration = {
	id: "claude-code",
	displayName: "Claude Code",
	skillsDir: ".claude/skills",
	globalSkillsDir: join(claudeHome, "skills"),
	detectInstalled: async () => existsSync(claudeHome),
	mcp: {
		configPath: ".mcp.json",
		format: "json",
		serversKey: "mcpServers",
		serverKey: "capa",
		entryUrlKey: "url",
		entryType: "http",
		supportsSubAgentEntries: true,
		defaultMcpFallbackPath: ".mcp.json",
	},
	// Claude Code reads AGENTS.md natively since v2.1.277, but only when no CLAUDE.md exists.
	// Docs: https://code.claude.com/docs/en/memory
	instructions: {
		filename: "AGENTS.md",
		legacyFilename: "CLAUDE.md",
		legacyFilenameHint:
			"Claude Code reads only CLAUDE.md when both files exist. Add an `@AGENTS.md` line to CLAUDE.md, or set Project instructions to claude-md-and-agents-md in /config.",
	},
	rules: {
		dir: ".claude/rules",
		extension: ".md",
		frontmatter: "yaml",
		fieldMap: { appliesTo: "paths" },
	},
	subagents: {
		dir: ".claude/agents",
		extension: ".md",
		format: "markdown-frontmatter",
		fields: { model: "inherit" },
		// `tools:` is an allow-list; omitting it inherits everything.
		// Docs: https://code.claude.com/docs/en/sub-agents
		nativeTools: { key: "tools", mcpPattern: "mcp__capa-{id}" },
	},
	pluginManifestPaths: [".claude-plugin/plugin.json"],
	pluginProviderId: "claude",
	pluginRootVars: ["CLAUDE_PLUGIN_ROOT"],
	wrap: { binary: "claude", kind: "cli" },
	hooks: {
		// Hook commands are per-machine (script cache paths, project id), so they
		// go to the uncommitted .claude/settings.local.json, not the shared
		// settings.json. Claude Code merges hooks across both files.
		// Docs: https://code.claude.com/docs/en/settings
		storage: {
			kind: "inline-config",
			configPath: ".claude/settings.local.json",
			format: "json",
			hooksKey: "hooks",
			local: true,
			previousConfigPath: ".claude/settings.json",
		},
		shape: "claude",
		supportsNameTag: true,
		// https://code.claude.com/docs/en/hooks: `args` spawns without a shell.
		supportsExecArgs: true,
		// Claude common hook stdin: session_id (chat) + prompt_id (turn).
		// Docs: https://code.claude.com/docs/en/hooks
		activityCorrelation: {
			conversationIdFields: ["session_id"],
			generationIdFields: ["prompt_id"],
		},
		activityAttributes: {
			attributes: [
				{ key: "model", fields: ["model"] },
				{ key: "cwd", fields: ["cwd"] },
				{ key: "permission_mode", fields: ["permission_mode"] },
				{ key: "transcript_path", fields: ["transcript_path"] },
				{ key: "hook_event_name", fields: ["hook_event_name"] },
				{ key: "tool_use_id", fields: ["tool_use_id"] },
				{ key: "agent_type", fields: ["agent_type"] },
				{ key: "agent_id", fields: ["agent_id"] },
				{ key: "session_reason", fields: ["reason"] },
				{ key: "source", fields: ["source"] },
			],
		},
		// Claude PostToolUse carries the result as tool_response (not tool_output).
		activityResultFields: ["tool_response", "tool_output", "output", "result"],
		eventMap: {
			sessionStart: { event: "SessionStart" },
			sessionEnd: { event: "SessionEnd" },
			userPromptSubmit: { event: "UserPromptSubmit" },
			beforeTool: { event: "PreToolUse" },
			afterTool: { event: "PostToolUse" },
			afterToolFailure: { event: "PostToolUseFailure" },
			beforeShell: { event: "PreToolUse", matcherPrefix: "Bash" },
			afterShell: { event: "PostToolUse", matcherPrefix: "Bash" },
			// Cursor has a dedicated beforeReadFile; Claude covers reads via
			// PostToolUse — we intentionally omit beforeFileRead here so activity
			// does not double-count Read (before + after).
			afterFileEdit: {
				event: "PostToolUse",
				matcherPrefix: "Edit|MultiEdit|Write",
			},
			// A bare word matcher is an exact tool-name match; MCP tools need the regex.
			beforeMcpCall: { event: "PreToolUse", matcherPrefix: "mcp__.*" },
			afterMcpCall: { event: "PostToolUse", matcherPrefix: "mcp__.*" },
			subagentStart: { event: "SubagentStart" },
			subagentStop: { event: "SubagentStop" },
			preCompact: { event: "PreCompact" },
			stop: { event: "Stop" },
		},
	},
};
