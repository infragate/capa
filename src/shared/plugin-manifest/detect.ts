import type { Dirent } from "fs";
import { existsSync, readdirSync, readFileSync } from "fs";
import { dirname, join, posix } from "path";
import type {
	NormalizedPluginMCPServerDef,
	PluginProvider,
	UnifiedPluginManifest,
	UnifiedRuleEntry,
} from "../../types/plugin";
import {
	getAllProviders,
	getProvider,
	getProviderByPluginProviderId,
} from "../providers";
import {
	isAgentPluginsManifest,
	parseAgentPluginsManifest,
} from "./agent-plugins-parser";
import { parseAgentEntries } from "./agents-parser";
import { parseClaudeManifest, parseCodexManifest } from "./claude-parser";
import { discoverDefaultCommands } from "./commands-parser";
import { parseCursorManifest } from "./cursor-parser";
import { discoverDefaultHooks, parseHooksField } from "./hooks-parser";
import { normalizeMcpServerEntry } from "./mcp-parser";
import { discoverDefaultRules, parseRuleEntries } from "./rules-parser";
import {
	detectSkippedArtifacts,
	UI_MODULES_ARTIFACT,
} from "./skipped-artifacts";
import { isPlainObject, parseSkillsField } from "./types-helpers";

/** Map capabilities provider names to plugin provider (manifest) names */
function toPluginProvider(provider: string): PluginProvider | null {
	const entry =
		getProvider(provider) ?? getProviderByPluginProviderId(provider);
	if (entry?.pluginProviderId) {
		return entry.pluginProviderId as PluginProvider;
	}
	const p = provider.toLowerCase();
	if (p === "cursor") return "cursor";
	if (p === "claude-code" || p === "claude") return "claude";
	return null;
}

/** Agent Plugins manifest path, relative to the plugin root. */
const AGENT_PLUGINS_MANIFEST_PATH = "plugin.json";

function getPluginManifestContainerDirs(): Set<string> {
	return new Set(
		getAllProviders()
			.flatMap((p) => (p.pluginManifestPaths ?? []).map((mp) => dirname(mp)))
			.filter((d) => d && d !== "."),
	);
}

/**
 * Discovery order: preferred providers first (in order), then fallback providers
 * that have pluginManifestPaths defined.
 *
 * Special-case: when Claude is among the preferred providers we hoist it to
 * the front of the queue regardless of where the user listed it in
 * `capabilities.providers`. Many real-world plugins (Slack, Atlassian, …)
 * ship both `.claude-plugin/plugin.json` and `.cursor-plugin/plugin.json`,
 * but only the Claude variant carries a complete OAuth2 block (clientId +
 * callbackPort). The Cursor variant typically omits the callback port and
 * forces capa to fall back to its own /api/.../oauth/callback URL, which
 * auth servers reject because the registered redirect URIs only allow the
 * loopback /callback form the Claude config describes.
 *
 * The vendor-neutral Agent Plugins root `plugin.json` (agent-plugins.org) is
 * always tried last, so dual-shipped plugins keep their richer provider manifest.
 *
 * Returns ordered list of (provider, manifestPath).
 */
function getManifestSearchOrder(
	preferredProviders: string[],
): { provider: PluginProvider; path: string }[] {
	const order: { provider: PluginProvider; path: string }[] = [];
	const seenPaths = new Set<string>();

	const claudeFirst = (ids: string[]): string[] => {
		const claudeId = ids.find((id) => {
			const entry = getProvider(id);
			return entry?.pluginProviderId === "claude";
		});
		if (!claudeId) return ids;
		return [claudeId, ...ids.filter((id) => id !== claudeId)];
	};

	for (const p of claudeFirst(preferredProviders)) {
		const entry = getProvider(p);
		if (entry?.pluginManifestPaths) {
			const prov = toPluginProvider(p);
			if (!prov) continue;
			for (const mp of entry.pluginManifestPaths) {
				if (!seenPaths.has(mp)) {
					seenPaths.add(mp);
					order.push({ provider: prov, path: mp });
				}
			}
		}
	}

	// Fallback: every provider that exposes plugin manifest paths, Claude first.
	const allProviders = getAllProviders();
	const fallbackIds = claudeFirst(allProviders.map((p) => p.id));
	for (const id of fallbackIds) {
		const entry = getProvider(id);
		if (!entry?.pluginManifestPaths) continue;
		const prov = toPluginProvider(entry.id);
		if (!prov) continue;
		for (const mp of entry.pluginManifestPaths) {
			if (!seenPaths.has(mp)) {
				seenPaths.add(mp);
				order.push({ provider: prov, path: mp });
			}
		}
	}

	order.push({ provider: "agent-plugins", path: AGENT_PLUGINS_MANIFEST_PATH });
	return order;
}

/**
 * Detect and parse the first available plugin manifest in the repo.
 * preferredProviders: e.g. capabilities.providers (['cursor', 'claude-code']).
 *
 * Hooks come from every harness variant the plugin ships (`.claude-plugin`,
 * `.cursor-plugin`, `.codex-plugin`), each tagged with its harness, so
 * preferring Claude for MCP/OAuth does not drop another harness's hooks.
 */
export function detectAndParseManifest(
	repoRoot: string,
	preferredProviders: string[],
): UnifiedPluginManifest | null {
	const order = getManifestSearchOrder(preferredProviders);

	for (const { provider, path } of order) {
		const fullPath = join(repoRoot, path);
		if (!existsSync(fullPath)) continue;

		try {
			const content = readFileSync(fullPath, "utf-8");
			const data = JSON.parse(content);
			const reg =
				getProvider(provider) ?? getProviderByPluginProviderId(provider);
			const manifestDir = posix.dirname(path.split(/[/\\]/).join("/")) || ".";
			let manifest: UnifiedPluginManifest | null = null;
			if (reg?.parsePluginManifest) {
				manifest = reg.parsePluginManifest(
					repoRoot,
					data,
					manifestDir,
				) as UnifiedPluginManifest;
			} else if (provider === "cursor") {
				manifest = parseCursorManifest(repoRoot, data, manifestDir);
			} else if (provider === "claude") {
				manifest = parseClaudeManifest(repoRoot, data, manifestDir);
			} else if (provider === "codex") {
				manifest = parseCodexManifest(repoRoot, data, manifestDir);
			} else if (provider === "agent-plugins") {
				// null when the root plugin.json is not an Agent Plugins manifest
				manifest = parseAgentPluginsManifest(repoRoot, data);
			}
			if (manifest) {
				return mergeVariants(repoRoot, manifest, path);
			}
		} catch {
			// skip invalid manifest
		}
	}

	// Fallback: no manifest — discover skills/, commands/, agents/, hooks/, rules/, .mcp.json
	const skillEntries = parseSkillsField(repoRoot, undefined, "skills");
	const defaultMcpRel =
		getProvider("claude-code")?.mcp?.defaultMcpFallbackPath ??
		getProviderByPluginProviderId("claude")?.mcp?.defaultMcpFallbackPath ??
		".mcp.json";
	const defaultMcpPath = join(repoRoot, defaultMcpRel);
	let mcpServers: Record<string, NormalizedPluginMCPServerDef> = {};
	if (existsSync(defaultMcpPath)) {
		try {
			const content = readFileSync(defaultMcpPath, "utf-8");
			const data = JSON.parse(content);
			const obj = data.mcpServers ?? data;
			if (obj && typeof obj === "object") {
				for (const [key, value] of Object.entries(obj)) {
					const n = normalizeMcpServerEntry(value);
					if (n) mcpServers[key] = n;
				}
			}
		} catch {
			// ignore
		}
	}

	const commandEntries = discoverDefaultCommands(repoRoot);
	const knownSkillIds = new Set([
		...skillEntries.map((s) => s.id),
		...commandEntries.map((c) => c.id),
	]);
	const agentEntries = parseAgentEntries(repoRoot, {}, knownSkillIds);
	const hookEntries = discoverDefaultHooks(repoRoot);
	const ruleEntries = discoverDefaultRules(repoRoot);
	const skippedArtifacts = detectSkippedArtifacts(repoRoot);

	if (
		skillEntries.length > 0 ||
		commandEntries.length > 0 ||
		agentEntries.length > 0 ||
		hookEntries.length > 0 ||
		ruleEntries.length > 0 ||
		Object.keys(mcpServers).length > 0
	) {
		return {
			name: "discovered",
			provider: "claude",
			skillEntries,
			commandEntries,
			agentEntries,
			hookEntries,
			ruleEntries,
			mcpServers,
			skippedArtifacts:
				skippedArtifacts.length > 0 ? skippedArtifacts : undefined,
		};
	}

	return null;
}

/**
 * Absorb what every other harness variant the plugin ships says for its own
 * harness: hooks from each variant manifest, and native rules from each
 * provider's rules dir (`.cursor/rules`, `.windsurf/rules`, ...) or a variant
 * manifest's `rules` key.
 *
 * Hooks stay on their harness: a variant that says `hooks: {}` (Superpowers on
 * Codex) gets none, and a harness without a variant gets none. Only hooks a
 * variant manifest declares (or its default `hooks/hooks.json`) are read,
 * never project files like `.codex/hooks.json`. Rules dirs are read because
 * rules are inert text; hook and settings files in them never are.
 */
function mergeVariants(
	repoRoot: string,
	primary: UnifiedPluginManifest,
	primaryPath: string,
): UnifiedPluginManifest {
	const hookEntries = [...(primary.hookEntries ?? [])];
	const ruleEntries = [...(primary.ruleEntries ?? [])];
	const addRules = (found: UnifiedRuleEntry[], providers: string[]) => {
		for (const r of found) {
			// Generic rules already cover this file (e.g. a Cursor winner's
			// `rules: ./.cursor/rules`).
			if (ruleEntries.some((e) => e.relativePath === r.relativePath)) continue;
			// Ponytail ships the same `ponytail` rule once per harness dir.
			const taken = (id: string) => ruleEntries.some((e) => e.id === id);
			let id = taken(r.id) ? `${r.id}-${providers[0]}` : r.id;
			for (let n = 2; taken(id); n++) id = `${r.id}-${providers[0]}-${n}`;
			ruleEntries.push({ ...r, id, providers });
		}
	};

	let uiModules = false;
	for (const provider of getAllProviders()) {
		for (const rel of provider.pluginManifestPaths ?? []) {
			if (rel === primaryPath) continue;
			const abs = join(repoRoot, rel);
			if (!existsSync(abs)) continue;
			try {
				const data = JSON.parse(readFileSync(abs, "utf-8"));
				const record = isPlainObject(data) ? data : {};
				const hooks = parseHooksField(repoRoot, record);
				uiModules ||= hooks.uiModules;
				for (const h of hooks.entries) {
					const tagged = { ...h, targetProvider: provider.id };
					const dup = hookEntries.some(
						(e) =>
							e.event === tagged.event &&
							e.command === tagged.command &&
							e.prompt === tagged.prompt &&
							e.targetProvider === tagged.targetProvider,
					);
					if (!dup) hookEntries.push(tagged);
				}
				if (record.rules !== undefined) {
					addRules(parseRuleEntries(repoRoot, { rules: record.rules }), [provider.id]);
				}
			} catch {
				// variant manifest unreadable: keep the others
			}
		}
	}

	// Providers sharing a rules dir (`.agents/rules`) share one native copy.
	// Only the harness's own rule extension counts (Copilot: `.instructions.md`);
	// Cursor also reads plain `.md`.
	const byDir = new Map<string, { providers: string[]; exts: Set<string> }>();
	for (const p of getAllProviders()) {
		if (!p.rules?.dir) continue;
		const dir = p.rules.dir.replace(/\\/g, "/");
		const group = byDir.get(dir) ?? { providers: [], exts: new Set<string>() };
		group.providers.push(p.id);
		group.exts.add(p.rules.extension);
		if (p.rules.extension === ".mdc") group.exts.add(".md");
		byDir.set(dir, group);
	}
	for (const [dir, { providers, exts }] of byDir) {
		if (!existsSync(join(repoRoot, dir))) continue;
		addRules(parseRuleEntries(repoRoot, { rules: dir }, [...exts]), providers);
	}

	const skipped = primary.skippedArtifacts ?? [];
	const skippedArtifacts =
		uiModules && !skipped.includes(UI_MODULES_ARTIFACT)
			? [...skipped, UI_MODULES_ARTIFACT]
			: skipped;
	if (
		hookEntries.length === (primary.hookEntries ?? []).length &&
		ruleEntries.length === (primary.ruleEntries ?? []).length &&
		skippedArtifacts === skipped
	) {
		return primary;
	}
	return {
		...primary,
		hookEntries,
		ruleEntries,
		...(skippedArtifacts.length > 0 ? { skippedArtifacts } : {}),
	};
}

/**
 * Information about a plugin manifest discovered inside a repository snapshot.
 * `subpath` is the path relative to the snapshot root (empty string when the
 * manifest lives at the root).
 */
export interface DiscoveredPluginEntry {
	subpath: string;
	/** Manifest name from the JSON file (or directory basename when missing). */
	manifestName: string;
	/** Directory basename containing the manifest dir (or '' when at the repo root). */
	dirName: string;
	manifestFile: string;
}

/** Directories that should never be descended into during plugin discovery. */
const PLUGIN_WALK_SKIP = new Set([
	"node_modules",
	".git",
	".github",
	".gitlab",
	".vscode",
	".idea",
	"dist",
	"build",
	"out",
	"target",
	"__tests__",
]);

const PLUGIN_MANIFEST_CONTAINER_DIRS = getPluginManifestContainerDirs();

/**
 * Walk `repoRoot` recursively and return every directory containing a recognized
 * plugin manifest. Each entry records the manifest's relative subpath, its
 * directory basename, and the `name` field declared inside the manifest JSON.
 * Used by `findPluginInDirectory` for `@<name>`-style search resolution and by
 * `capa add` to list available plugins after a clone.
 */
export function discoverPluginEntries(
	repoRoot: string,
	preferredProviders: string[],
): DiscoveredPluginEntry[] {
	const manifestRelativePaths = getManifestSearchOrder(preferredProviders).map(
		(o) => o.path,
	);
	const seenDirs = new Set<string>();
	const found: DiscoveredPluginEntry[] = [];

	function visit(currentDir: string, relPath: string): void {
		for (const manifestRel of manifestRelativePaths) {
			const candidate = join(currentDir, manifestRel);
			if (!existsSync(candidate)) continue;
			const containerKey = relPath || ".";
			if (seenDirs.has(containerKey)) continue;

			let manifestName: string | undefined;
			let data: unknown;
			try {
				data = JSON.parse(readFileSync(candidate, "utf-8"));
				const name = (data as { name?: unknown } | null)?.name;
				if (typeof name === "string" && name.length > 0) manifestName = name;
			} catch {
				// Malformed manifest is treated as if no name was declared.
			}
			// A bare plugin.json only counts when it is an Agent Plugins manifest.
			if (
				manifestRel === AGENT_PLUGINS_MANIFEST_PATH &&
				!isAgentPluginsManifest(data)
			) {
				continue;
			}
			seenDirs.add(containerKey);

			const dirName = relPath
				? (relPath.split(/[/\\]/).filter(Boolean).pop() ?? "")
				: "";
			found.push({
				subpath: relPath,
				manifestName: manifestName ?? dirName,
				dirName,
				manifestFile: candidate,
			});
			break;
		}

		let items: Dirent[];
		try {
			items = readdirSync(currentDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const item of items) {
			if (!item.isDirectory()) continue;
			const name = item.name;
			if (PLUGIN_WALK_SKIP.has(name)) continue;
			// Skip dotfiles except plugin manifest container dirs (handled above at parent level).
			if (name.startsWith(".") && !PLUGIN_MANIFEST_CONTAINER_DIRS.has(name))
				continue;
			// Don't descend into manifest container dirs — we've already recorded their parent.
			if (PLUGIN_MANIFEST_CONTAINER_DIRS.has(name)) continue;
			visit(join(currentDir, name), relPath ? `${relPath}/${name}` : name);
		}
	}

	visit(repoRoot, "");
	return found;
}

/**
 * Locate a plugin inside a cloned repository snapshot using the same `@<name>`
 * semantics as skills: the search target matches either the manifest's
 * containing-directory basename or the `name` field declared in the manifest's
 * JSON file. Returns the discovered entry plus a parsed `UnifiedPluginManifest`.
 */
export function findPluginInDirectory(
	repoRoot: string,
	searchName: string,
	preferredProviders: string[],
): { entry: DiscoveredPluginEntry; manifest: UnifiedPluginManifest } | null {
	const entries = discoverPluginEntries(repoRoot, preferredProviders);
	// Match by directory basename first (cheapest, deterministic), then by manifest name.
	const target =
		entries.find((e) => e.dirName === searchName) ??
		entries.find((e) => e.manifestName === searchName);
	if (!target) return null;

	const pluginRoot = target.subpath ? join(repoRoot, target.subpath) : repoRoot;
	const manifest = detectAndParseManifest(pluginRoot, preferredProviders);
	if (!manifest) return null;
	return { entry: target, manifest };
}

/**
 * Bounded lookup for a nested plugin by capa entry id when the repo root has
 * no plugin manifest (typical marketplace monorepo). Avoids a full-tree walk:
 * 1) try `<repoRoot>/<id>` as a direct child
 * 2) read Cursor/Claude marketplace catalogs at the root and map name → source
 */
export function resolveNestedPluginById(
	repoRoot: string,
	pluginId: string,
	preferredProviders: string[],
): { entry: DiscoveredPluginEntry; manifest: UnifiedPluginManifest } | null {
	if (
		!pluginId ||
		pluginId.includes("/") ||
		pluginId.includes("\\") ||
		pluginId.includes("..")
	) {
		return null;
	}

	const tryAt = (
		relPath: string,
	): { entry: DiscoveredPluginEntry; manifest: UnifiedPluginManifest } | null => {
		const cleaned = relPath
			.replace(/\\/g, "/")
			.replace(/^\/+/, "")
			.replace(/\/+$/, "");
		if (
			!cleaned ||
			cleaned.split("/").some((seg) => !seg || seg === "." || seg === "..")
		) {
			return null;
		}
		const pluginRoot = join(repoRoot, cleaned);
		if (!existsSync(pluginRoot)) return null;
		const manifest = detectAndParseManifest(pluginRoot, preferredProviders);
		if (!manifest) return null;
		const dirName = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
		let manifestFile = "";
		for (const { path } of getManifestSearchOrder(preferredProviders)) {
			const candidate = join(pluginRoot, path);
			if (existsSync(candidate)) {
				manifestFile = candidate;
				break;
			}
		}
		return {
			entry: {
				subpath: cleaned,
				manifestName: manifest.name || dirName,
				dirName,
				manifestFile,
			},
			manifest,
		};
	};

	const direct = tryAt(pluginId);
	if (direct) return direct;

	const catalogRels = [
		".cursor-plugin/marketplace.json",
		".claude-plugin/marketplace.json",
	];
	for (const catalogRel of catalogRels) {
		const catalogPath = join(repoRoot, catalogRel);
		if (!existsSync(catalogPath)) continue;
		try {
			const data = JSON.parse(readFileSync(catalogPath, "utf8")) as {
				plugins?: unknown;
			};
			const plugins = Array.isArray(data.plugins) ? data.plugins : [];
			for (const raw of plugins) {
				if (!raw || typeof raw !== "object") continue;
				const p = raw as { name?: unknown; source?: unknown };
				const name = typeof p.name === "string" ? p.name : "";
				const source = typeof p.source === "string" ? p.source : "";
				if (name !== pluginId && source !== pluginId) continue;
				if (!source) continue;
				const located = tryAt(source);
				if (located) return located;
			}
		} catch {
			// ignore malformed catalogs
		}
	}

	return null;
}
