import type { UnifiedPluginManifest } from "../../types/plugin";
import { getProvider, getProviderByPluginProviderId } from "../providers";
import { parseAgentEntries } from "./agents-parser";
import { parseCommandEntries } from "./commands-parser";
import { parseHooksField } from "./hooks-parser";
import { parseMcpServers } from "./mcp-parser";
import { parseRuleEntries } from "./rules-parser";
import {
	detectSkippedArtifacts,
	UI_MODULES_ARTIFACT,
} from "./skipped-artifacts";
import {
	isPlainObject,
	parseSkillsField,
	parseSkillsRaw,
} from "./types-helpers";

function buildUnified(
	repoRoot: string,
	record: Record<string, unknown>,
	provider: "claude" | "codex",
	mcpServers: ReturnType<typeof parseMcpServers>,
	targetProvider: string,
): UnifiedPluginManifest {
	const name = typeof record.name === "string" ? record.name : "unknown";
	const skillEntries = parseSkillsField(
		repoRoot,
		parseSkillsRaw(record.skills),
		"skills",
	);
	const knownSkillIds = new Set(skillEntries.map((s) => s.id));
	const commandEntries = parseCommandEntries(repoRoot, record);
	for (const c of commandEntries) knownSkillIds.add(c.id);

	const agentEntries = parseAgentEntries(repoRoot, record, knownSkillIds);
	const hooks = parseHooksField(repoRoot, record);
	const hookEntries = hooks.entries.map((h) => ({ ...h, targetProvider }));
	// Rules are primarily a Cursor plugin component; still scan for Claude
	// plugins that happen to ship a rules/ directory.
	const ruleEntries = parseRuleEntries(repoRoot, record);
	const skippedArtifacts = detectSkippedArtifacts(repoRoot);
	if (hooks.uiModules) skippedArtifacts.push(UI_MODULES_ARTIFACT);

	return {
		name,
		version: typeof record.version === "string" ? record.version : undefined,
		description:
			typeof record.description === "string" ? record.description : undefined,
		provider,
		skillEntries,
		commandEntries,
		agentEntries,
		hookEntries,
		ruleEntries,
		mcpServers,
		skippedArtifacts: skippedArtifacts.length > 0 ? skippedArtifacts : undefined,
	};
}

export function parseClaudeManifest(
	repoRoot: string,
	data: unknown,
	manifestDir: string = ".claude-plugin",
): UnifiedPluginManifest {
	const record = isPlainObject(data) ? data : {};
	const fallback =
		getProvider("claude-code")?.mcp?.defaultMcpFallbackPath ??
		getProviderByPluginProviderId("claude")?.mcp?.defaultMcpFallbackPath;
	const mcpServers = parseMcpServers(repoRoot, data, fallback, manifestDir);
	return buildUnified(repoRoot, record, "claude", mcpServers, "claude-code");
}

/** `.codex-plugin/plugin.json` uses Claude's manifest and hooks shape. */
export function parseCodexManifest(
	repoRoot: string,
	data: unknown,
	manifestDir: string = ".codex-plugin",
): UnifiedPluginManifest {
	const record = isPlainObject(data) ? data : {};
	const fallback =
		getProvider("claude-code")?.mcp?.defaultMcpFallbackPath ?? ".mcp.json";
	const mcpServers = parseMcpServers(repoRoot, data, fallback, manifestDir);
	return buildUnified(repoRoot, record, "codex", mcpServers, "codex");
}
