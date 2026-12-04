import type { UnifiedPluginManifest } from "../../types/plugin";
import { getProvider } from "../providers";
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

/**
 * Cursor's CLI registers `http://localhost:8787/callback` as its OAuth2 loopback
 * redirect URI. When capa picks a plugin's cursor manifest (because a claude
 * variant either doesn't exist or isn't a preferred provider) the .cursor-mcp.json
 * embeds the OAuth `client_id` of Cursor's registered app but omits the callback
 * port — Cursor itself uses the `cursor://anysphere.cursor-mcp/oauth/callback`
 * custom scheme which capa, being a CLI, cannot receive. Defaulting to the
 * Cursor CLI's loopback lets capa impersonate the CLI for the same client_id.
 */
export const CURSOR_CLI_CALLBACK_PORT = 8787;

/**
 * For each MCP server with embedded oauth2 clientId but no callbackPort,
 * inject the Cursor CLI's loopback port. Done in-place on the parsed map.
 * Runs after normalizeOAuth2Block, so only camelCase fields are present.
 */
function applyCursorCliLoopback(
	mcpServers: ReturnType<typeof parseMcpServers>,
): void {
	for (const def of Object.values(mcpServers)) {
		if (!def.oauth2) continue;
		const o = def.oauth2;
		if (o.clientId && !(typeof o.callbackPort === "number" && o.callbackPort > 0)) {
			o.callbackPort = CURSOR_CLI_CALLBACK_PORT;
		}
	}
}

export function parseCursorManifest(
	repoRoot: string,
	data: unknown,
	manifestDir: string = ".cursor-plugin",
): UnifiedPluginManifest {
	const record = isPlainObject(data) ? data : {};
	const name = typeof record.name === "string" ? record.name : "unknown";
	const skillEntries = parseSkillsField(
		repoRoot,
		parseSkillsRaw(record.skills),
		"skills",
	);
	const fallback = getProvider("cursor")?.mcp?.defaultMcpFallbackPath;
	const mcpServers = parseMcpServers(repoRoot, data, fallback, manifestDir);
	applyCursorCliLoopback(mcpServers);

	const knownSkillIds = new Set(skillEntries.map((s) => s.id));
	const commandEntries = parseCommandEntries(repoRoot, record);
	for (const c of commandEntries) knownSkillIds.add(c.id);

	const agentEntries = parseAgentEntries(repoRoot, record, knownSkillIds);
	const hooks = parseHooksField(repoRoot, record);
	const hookEntries = hooks.entries.map((h) => ({
		...h,
		targetProvider: "cursor",
	}));
	const ruleEntries = parseRuleEntries(repoRoot, record);
	const skippedArtifacts = detectSkippedArtifacts(repoRoot);
	if (hooks.uiModules) skippedArtifacts.push(UI_MODULES_ARTIFACT);

	return {
		name,
		version: typeof record.version === "string" ? record.version : undefined,
		description:
			typeof record.description === "string" ? record.description : undefined,
		provider: "cursor",
		skillEntries,
		commandEntries,
		agentEntries,
		hookEntries,
		ruleEntries,
		mcpServers,
		skippedArtifacts: skippedArtifacts.length > 0 ? skippedArtifacts : undefined,
	};
}
