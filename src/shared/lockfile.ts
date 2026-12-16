/**
 * Read/write helpers for `capabilities.lock`.
 *
 * The lockfile lives next to the winning capabilities file. New writes are
 * in the config format; active lock contents are recognized without read-side writes.
 */

import TOML from "@iarna/toml";
import { existsSync, lstatSync } from "fs";
import * as yaml from "js-yaml";
import { dirname, join, resolve } from "path";
import type {
	Lockfile,
	LockfileFormat,
	LockHookEntry,
	LockPluginEntry,
	LockProviderConfigEntry,
	LockSkillEntry,
	LockSource,
} from "../types/lockfile";
import { VERSION } from "../version";
import { logger } from "./logger";
import { listExistingCapabilitiesCandidatesSync } from "./paths";

export const LOCKFILE_NAME = "capabilities.lock";

/** Explicit internal location, used when wrap writes to its private tree. */
export interface LockfileLocation {
  path: string;
  format: LockfileFormat;
  private?: boolean;
}

export function getLockfilePath(projectPath: string): string {
  const selected = listExistingCapabilitiesCandidatesSync(projectPath)[0];
  return join(selected ? dirname(selected.path) : resolve(projectPath), LOCKFILE_NAME);
}

export function detectLockfileFormat(projectPath: string): LockfileFormat {
  return listExistingCapabilitiesCandidatesSync(projectPath)[0]?.format ?? "yaml";
}

export function resolveLockfileLocation(projectPath: string, options: {
  privateRoot?: boolean;
  config?: { path: string; format: LockfileFormat } | null;
} = {}): LockfileLocation {
  const config = options.config === undefined ? listExistingCapabilitiesCandidatesSync(projectPath)[0] : options.config;
  return {
    path: join(options.privateRoot || !config ? resolve(projectPath) : dirname(config.path), LOCKFILE_NAME),
    format: config?.format ?? "yaml",
    private: options.privateRoot === true,
  };
}

/**
 * Build a fresh, empty lockfile struct.
 */
export function emptyLockfile(): Lockfile {
	return {
		version: 1,
		generator: `capa@${VERSION}`,
		generatedAt: new Date().toISOString(),
		skills: [],
		plugins: [],
		hooks: [],
	};
}

function isLockSource(value: unknown): value is LockSource {
	return value === "github" || value === "gitlab" || value === "git";
}

function isLockHookSource(value: unknown): value is LockHookEntry["source"] {
	return value === "github" || value === "gitlab" || value === "remote";
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

/** Nullable metadata defaults are checked against entry types, not used for key order. */
type NullDefaults<T> = { [K in keyof T as null extends T[K] ? K : never]-?: null };
const skillNulls: NullDefaults<LockSkillEntry> = { requestedVersion: null, requestedRef: null, resolvedVersion: null };
const pluginNulls: NullDefaults<LockPluginEntry> = { subpath: null, requestedSearchName: null, requestedVersion: null, requestedRef: null, resolvedVersion: null, manifestVersion: null };
const hookNulls: NullDefaults<LockHookEntry> = { repo: null, url: null, requestedVersion: null, requestedRef: null, resolvedRef: null, resolvedVersion: null };

function decodeTomlEntries(entries: unknown[], defaults: object): unknown[] {
  return entries.map(entry => entry && typeof entry === "object" && !Array.isArray(entry) ? { ...defaults, ...entry } : entry);
}

export function isValidSkillLockEntry(x: unknown): x is LockSkillEntry {
	if (!x || typeof x !== "object") return false;
	const e = x as Record<string, unknown>;
	return (
		typeof e.id === "string" &&
		e.id.length > 0 &&
		isLockSource(e.source) &&
		typeof e.repo === "string" &&
		(e.source !== "git" || typeof e.url === "string") &&
		typeof e.skillName === "string" &&
		isNullableString(e.requestedVersion) &&
		isNullableString(e.requestedRef) &&
		typeof e.resolvedRef === "string" &&
		isNullableString(e.resolvedVersion)
	);
}

export function isValidHookLockEntry(x: unknown): x is LockHookEntry {
	if (!x || typeof x !== "object") return false;
	const e = x as Record<string, unknown>;
	return (
		typeof e.id === "string" &&
		e.id.length > 0 &&
		isLockHookSource(e.source) &&
		isNullableString(e.repo) &&
		isNullableString(e.url) &&
		isNullableString(e.requestedVersion) &&
		isNullableString(e.requestedRef) &&
		isNullableString(e.resolvedRef) &&
		isNullableString(e.resolvedVersion) &&
		typeof e.bodySha256 === "string"
	);
}

export function isValidPluginLockEntry(x: unknown): x is LockPluginEntry {
	if (!x || typeof x !== "object") return false;
	const e = x as Record<string, unknown>;
	return (
		typeof e.id === "string" &&
		e.id.length > 0 &&
		isLockSource(e.source) &&
		typeof e.repo === "string" &&
		(e.source !== "git" || typeof e.url === "string") &&
		isNullableString(e.subpath) &&
		isNullableString(e.requestedSearchName) &&
		isNullableString(e.requestedVersion) &&
		isNullableString(e.requestedRef) &&
		typeof e.resolvedRef === "string" &&
		isNullableString(e.resolvedVersion) &&
		typeof e.manifestName === "string" &&
		isNullableString(e.manifestVersion)
	);
}

export function isValidProviderConfigLockEntry(
	x: unknown,
): x is LockProviderConfigEntry {
	if (!x || typeof x !== "object") return false;
	const e = x as Record<string, unknown>;
	return (
		typeof e.provider === "string" &&
		e.provider.length > 0 &&
		typeof e.configPath === "string" &&
		Array.isArray(e.keyPath) &&
		e.keyPath.length > 0 &&
		e.keyPath.every((k) => typeof k === "string") &&
		Array.isArray(e.values) &&
		e.values.every((v) => typeof v === "string") &&
		typeof e.createdKey === "boolean"
	);
}

function filterLockEntries<T>(
	entries: unknown[],
	isValid: (entry: unknown) => entry is T,
	label: string,
): T[] {
	const valid: T[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (isValid(entry)) {
			valid.push(entry);
		} else {
			logger.warn(`Lockfile: skipping invalid ${label} entry at index ${i}`);
		}
	}
	return valid;
}

/**
 * Validate a parsed object against the lockfile schema. Throws on mismatch.
 * Currently only schema version 1 exists.
 */
function validateLockfile(parsed: unknown): Lockfile {
	if (!parsed || typeof parsed !== "object") {
		throw new Error("Lockfile is not an object");
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) {
		throw new Error(
			`Unsupported lockfile version: ${String(obj.version)} (expected 1)`,
		);
	}
	if (!Array.isArray(obj.skills)) {
		throw new Error("Lockfile.skills is not an array");
	}
	if (!Array.isArray(obj.plugins)) {
		throw new Error("Lockfile.plugins is not an array");
	}
	// Older lockfiles predate the hooks section — treat a missing field as [].
	const hooksValue = obj.hooks;
	const hooksArray = Array.isArray(hooksValue) ? hooksValue : [];
	const providerConfig = Array.isArray(obj.providerConfig)
		? filterLockEntries(
				obj.providerConfig,
				isValidProviderConfigLockEntry,
				"providerConfig",
			)
		: [];
	return {
		version: 1,
		generator:
			typeof obj.generator === "string" ? obj.generator : `capa@${VERSION}`,
		generatedAt:
			typeof obj.generatedAt === "string"
				? obj.generatedAt
				: new Date().toISOString(),
		skills: filterLockEntries(obj.skills, isValidSkillLockEntry, "skill"),
		plugins: filterLockEntries(obj.plugins, isValidPluginLockEntry, "plugin"),
		hooks: filterLockEntries(hooksArray, isValidHookLockEntry, "hook"),
		...(providerConfig.length > 0 ? { providerConfig } : {}),
	};
}

/**
 * Infer the on-disk lockfile format from content.
 * Active lock content can differ from a newly selected config format.
 */
/** Parse syntax before choosing a format; quoted marker text is not a format signal. */
export function sniffLockfileFormat(content: string): LockfileFormat {
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) return "json";
  try {
    const parsed = yaml.load(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return "yaml";
  } catch { /* TOML may not be valid YAML syntax. */ }
  try {
    TOML.parse(content);
    return "toml";
  } catch { return "yaml"; }
}

export function parseLockfileContent(content: string, format: LockfileFormat = sniffLockfileFormat(content)): Lockfile {
	const trimmed = content.trim();
	let parsed: unknown;
	if (format === "json" || trimmed.startsWith("{")) {
		parsed = JSON.parse(content);
	} else if (format === "toml") {
		parsed = TOML.parse(content);
		if (parsed && typeof parsed === "object") {
			const obj = parsed as Record<string, unknown>;
			if (Array.isArray(obj.skills)) {
				obj.skills = decodeTomlEntries(obj.skills, skillNulls);
			}
			if (Array.isArray(obj.plugins)) {
				obj.plugins = decodeTomlEntries(obj.plugins, pluginNulls);
			}
			if (Array.isArray(obj.hooks)) {
				obj.hooks = decodeTomlEntries(obj.hooks, hookNulls);
			}
		}
	} else {
		parsed = yaml.load(content);
	}
	return validateLockfile(parsed);
}

/** Read only the active lock; missing active files do not revive orphan pins. */
export async function loadLockfile(
  projectPath: string,
  location?: LockfileLocation,
): Promise<Lockfile | null> {
  const path = location?.path ?? getLockfilePath(projectPath);
  assertPrivateLockIsNotLinked(location);
  if (!existsSync(path)) return null;
  const content = await Bun.file(path).text();
  if (content.trim() === "") return null;
  return parseLockfileContent(content, sniffLockfileFormat(content));
}

/** An explicitly selected private lock must not redirect writes to real sources. */
function assertPrivateLockIsNotLinked(location?: LockfileLocation): void {
  if (!location?.private) return;
  try {
    const stat = lstatSync(location.path);
    if (stat.isSymbolicLink() || stat.nlink > 1) throw new Error(`Refusing linked private lock: ${location.path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Semantic identity of a lockfile for equality / wrap fingerprinting.
 * Excludes `generatedAt` so timestamp-only rewrites do not invalidate caches.
 */
export function lockfileSemanticPayload(lockfile: Lockfile): unknown {
	return {
		version: lockfile.version,
		generator: lockfile.generator,
		skills: lockfile.skills,
		plugins: lockfile.plugins,
		hooks: lockfile.hooks ?? [],
		providerConfig: lockfile.providerConfig ?? [],
	};
}

function canonicalLockValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalLockValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, canonicalLockValue(entry)]));
  }
  return value;
}

export function lockfileSemanticKey(lockfile: Lockfile): string {
  return JSON.stringify(canonicalLockValue(lockfileSemanticPayload(lockfile)));
}

/**
 * True when pins / generator match, ignoring `generatedAt`.
 */
export function lockfilesSemanticallyEqual(a: Lockfile, b: Lockfile): boolean {
	return lockfileSemanticKey(a) === lockfileSemanticKey(b);
}

/**
 * Serialize and write the lockfile for a project.
 * Skips the write when an existing lockfile already has the same semantic pins.
 */
export async function saveLockfile(
	projectPath: string,
	lockfile: Lockfile,
	formatOrLocation?: LockfileFormat | LockfileLocation,
): Promise<void> {
	const location = typeof formatOrLocation === "object" ? formatOrLocation : undefined;
	const path = location?.path ?? getLockfilePath(projectPath);
	const fmt = location?.format ?? (typeof formatOrLocation === "string" ? formatOrLocation : detectLockfileFormat(projectPath));
	assertPrivateLockIsNotLinked(location);
	try {
		// Read only an existing lock: on a first install the rejected read of a
		// missing file does not hold the compiled CLI's event loop open, so the
		// process exits mid-install.
		const existing = await loadLockfile(projectPath, location);
		if (
			existing &&
			lockfilesSemanticallyEqual(existing, lockfile) &&
			sniffLockfileFormat(await Bun.file(path).text()) === fmt
		) {
			return;
		}
	} catch {
		// Malformed on-disk lock — fall through and overwrite.
	}
	const content = serializeLockfile(lockfile, fmt);
	await Bun.write(path, content);
}

/**
 * Serialize a lockfile to a string. Exposed for testing.
 * Uses the lockfile's `generatedAt` as-is (callers bump it only when pins change).
 */
export function serializeLockfile(
	lockfile: Lockfile,
	format: LockfileFormat,
): string {
	if (format === "json") {
		return JSON.stringify(lockfile, null, 2) + "\n";
	}
	if (format === "toml") {
		return TOML.stringify(lockfile as unknown as TOML.JsonMap);
	}
	return yaml.dump(lockfile, { indent: 2, lineWidth: 120, noRefs: true });
}

/**
 * Tag to store on a lock entry after a snapshot resolve.
 *
 * The first install of an unpinned source discovers a semver tag and records it
 * as `resolvedVersion`. Later installs reuse the pinned commit. The snapshot
 * layer then reports no version: it only echoes a requested version, and the
 * offline fast path never asks git which tag that commit was. Keep the tag
 * already stored for that same commit. A newly discovered version wins, and a
 * tag from a different commit is not reused.
 */
export function preserveResolvedVersion(
	snapshot: { resolvedSha: string; resolvedVersion: string | null },
	previous: {
		resolvedRef: string | null;
		resolvedVersion: string | null;
	} | null,
): string | null {
	if (snapshot.resolvedVersion) return snapshot.resolvedVersion;
	if (
		previous?.resolvedRef &&
		sameResolvedCommit(previous.resolvedRef, snapshot.resolvedSha)
	) {
		return previous.resolvedVersion;
	}
	return null;
}

/** Git accepts either hex case; `rev-parse` returns lowercase. */
function sameResolvedCommit(a: string, b: string): boolean {
	const hex = /^[a-f0-9]{40}$/i;
	if (hex.test(a) && hex.test(b)) return a.toLowerCase() === b.toLowerCase();
	return a === b;
}

/**
 * Mutable builder used by the install pipeline to accumulate lock entries.
 *
 * Usage:
 *   const builder = new LockfileBuilder(loadedOrNull);
 *   builder.upsertSkill(entry);
 *   builder.upsertPlugin(entry);
 *   await saveLockfile(projectPath, builder.build());
 */
export class LockfileBuilder {
	private skills: Map<string, LockSkillEntry> = new Map();
	private plugins: Map<string, LockPluginEntry> = new Map();
	private hooks: Map<string, LockHookEntry> = new Map();
	/**
	 * Pins dropped by `forget`, kept as the last known-good value: `build` writes
	 * one back when nothing replaced it (its upgrade failed), unless the entry
	 * was pruned from the capabilities file.
	 */
	private forgotten = {
		skills: new Map<string, LockSkillEntry>(),
		plugins: new Map<string, LockPluginEntry>(),
		hooks: new Map<string, LockHookEntry>(),
	};
	private providerConfig: LockProviderConfigEntry[] = [];
	private generator: string;
	private generatedAt: string;
	/** Semantic key of the lockfile this builder was hydrated from (if any). */
	private initialSemanticKey: string | null;

	constructor(initial: Lockfile | null = null) {
		this.generator = initial?.generator ?? `capa@${VERSION}`;
		this.generatedAt = initial?.generatedAt ?? new Date().toISOString();
		this.initialSemanticKey = initial ? lockfileSemanticKey(initial) : null;
		if (initial) {
			for (const skill of initial.skills) this.skills.set(skill.id, skill);
			for (const plugin of initial.plugins) this.plugins.set(plugin.id, plugin);
			for (const hook of initial.hooks ?? []) this.hooks.set(hook.id, hook);
			this.providerConfig = [...(initial.providerConfig ?? [])];
		}
	}

	/**
	 * Look up a skill entry by id. Returns the entry only if its requested
	 * version/ref still matches what the capabilities file is asking for —
	 * otherwise the user changed the request and we must re-resolve.
	 */
	findSkill(
		id: string,
		requestedVersion: string | null,
		requestedRef: string | null,
	): LockSkillEntry | null {
		const entry = this.skills.get(id);
		if (!entry) return null;
		if ((entry.requestedVersion ?? null) !== (requestedVersion ?? null))
			return null;
		if ((entry.requestedRef ?? null) !== (requestedRef ?? null)) return null;
		return entry;
	}

	/**
	 * Look up a plugin entry by structured key.
	 *
	 * Match precedence:
	 *   • When `requestedSearchName` is set, the lookup pivots on that field and
	 *     ignores `subpath` (which is whatever the previous walk resolved to —
	 *     not a stable identity).
	 *   • Otherwise the lookup compares `subpath` directly.
	 */
	findPlugin(query: {
		source: string;
		repo: string;
		subpath: string | null;
		requestedSearchName?: string | null;
		requestedVersion: string | null;
		requestedRef: string | null;
	}): LockPluginEntry | null {
		const wantedSearch = query.requestedSearchName ?? null;
		for (const entry of this.plugins.values()) {
			if (entry.source !== query.source) continue;
			if (entry.repo !== query.repo) continue;
			const entrySearch = entry.requestedSearchName ?? null;
			if (entrySearch !== wantedSearch) continue;
			if (
				wantedSearch === null &&
				(entry.subpath ?? null) !== (query.subpath ?? null)
			)
				continue;
			if ((entry.requestedVersion ?? null) !== (query.requestedVersion ?? null))
				continue;
			if ((entry.requestedRef ?? null) !== (query.requestedRef ?? null))
				continue;
			return entry;
		}
		return null;
	}

	/**
	 * Look up a plugin pin by its stable install id.
	 *
	 * ID-only marketplace entries have no subpath in capabilities and no
	 * requested search name. The first install records the nested directory it
	 * discovered, so a later subpath lookup misses the pin. Match that entry
	 * by id when source, repo, and requested version/ref still agree, and only
	 * when the previous entry was itself ID-only (`requestedSearchName` is
	 * null). A `repo@name` search declaration is a different selector even
	 * when the install id, repository, version, and ref match.
	 */
	findPluginForInstallId(
		id: string,
		query: {
			source: string;
			repo: string;
			requestedVersion: string | null;
			requestedRef: string | null;
		},
	): LockPluginEntry | null {
		const entry = this.plugins.get(id);
		if (!entry) return null;
		if (entry.source !== query.source) return null;
		if (entry.repo !== query.repo) return null;
		if ((entry.requestedSearchName ?? null) !== null) return null;
		if ((entry.requestedVersion ?? null) !== (query.requestedVersion ?? null))
			return null;
		if ((entry.requestedRef ?? null) !== (query.requestedRef ?? null))
			return null;
		return entry;
	}

	upsertSkill(entry: LockSkillEntry): void {
		this.skills.set(entry.id, entry);
	}

	upsertPlugin(entry: LockPluginEntry): void {
		this.plugins.set(entry.id, entry);
	}

	/** Drop a plugin pin (used when per-plugin resolve fails after upsert). */
	removePlugin(id: string): void {
		this.plugins.delete(id);
	}

	/**
	 * Drop the skill, plugin and hook pins for these ids (all of them when no
	 * ids are given) so the next resolve moves them to the newest version the
	 * capabilities file allows. `providerConfig` and the initial semantic key
	 * are kept, so a no-op `capa upgrade` still leaves the lockfile untouched.
	 * A forgotten pin that nothing replaces is written back by `build`.
	 */
	forget(ids?: Iterable<string>): void {
		const wanted = ids ? new Set(ids) : null;
		for (const kind of ["skills", "plugins", "hooks"] as const) {
			const live: Map<string, unknown> = this[kind];
			const kept: Map<string, unknown> = this.forgotten[kind];
			for (const [id, entry] of [...live]) {
				if (wanted && !wanted.has(id)) continue;
				kept.set(id, entry);
				live.delete(id);
			}
		}
	}

	upsertHook(entry: LockHookEntry): void {
		this.hooks.set(entry.id, entry);
	}

	getProviderConfig(): LockProviderConfigEntry[] {
		return [...this.providerConfig];
	}

	/**
	 * Replace capa-owned provider config entries. Ownership records aren't
	 * resolution pins, so `--no-cache` installs seed these from the existing
	 * lockfile instead of dropping them.
	 */
	setProviderConfig(entries: LockProviderConfigEntry[]): void {
		this.providerConfig = sortProviderConfig(entries);
	}

	/**
	 * Look up a hook entry by id. Returns the entry only if its requested
	 * version/ref still matches what the capabilities file is asking for —
	 * otherwise we must re-resolve.
	 */
	findHook(
		id: string,
		requestedVersion: string | null,
		requestedRef: string | null,
	): LockHookEntry | null {
		const entry = this.hooks.get(id);
		if (!entry) return null;
		if ((entry.requestedVersion ?? null) !== (requestedVersion ?? null))
			return null;
		if ((entry.requestedRef ?? null) !== (requestedRef ?? null)) return null;
		return entry;
	}

	/**
	 * Drop any skills/plugins/hooks not present in the provided id sets. Called
	 * at the end of install to evict stale entries (e.g. user removed a skill).
	 */
	pruneToIds(
		skillIds: Set<string>,
		pluginIds: Set<string>,
		hookIds?: Set<string>,
	): void {
		const keep = { skills: skillIds, plugins: pluginIds, hooks: hookIds };
		for (const kind of ["skills", "plugins", "hooks"] as const) {
			const ids = keep[kind];
			if (!ids) continue;
			for (const map of [this[kind], this.forgotten[kind]] as Map<string, unknown>[]) {
				for (const id of [...map.keys()]) {
					if (!ids.has(id)) map.delete(id);
				}
			}
		}
	}

	build(): Lockfile {
		// A forgotten pin nothing replaced (its upgrade failed) stays as it was.
		const withForgotten = <T>(live: Map<string, T>, kept: Map<string, T>): T[] => [
			...live.values(),
			...[...kept].filter(([id]) => !live.has(id)).map(([, e]) => e),
		];
		const skills = withForgotten(this.skills, this.forgotten.skills).sort((a, b) =>
			a.id.localeCompare(b.id),
		);
		const plugins = withForgotten(this.plugins, this.forgotten.plugins).sort((a, b) =>
			a.id.localeCompare(b.id),
		);
		const hooks = withForgotten(this.hooks, this.forgotten.hooks).sort((a, b) =>
			a.id.localeCompare(b.id),
		);
		const lockfile: Lockfile = {
			version: 1,
			generator: this.generator,
			generatedAt: this.generatedAt,
			skills,
			plugins,
			hooks,
			...(this.providerConfig.length > 0
				? { providerConfig: sortProviderConfig(this.providerConfig) }
				: {}),
		};
		// Only restamp generator/generatedAt when the pins changed, so a no-op
		// install after a capa update leaves the lockfile untouched.
		if (
			this.initialSemanticKey === null ||
			lockfileSemanticKey(lockfile) !== this.initialSemanticKey
		) {
			lockfile.generator = `capa@${VERSION}`;
			lockfile.generatedAt = new Date().toISOString();
		}
		return lockfile;
	}
}

function sortProviderConfig(
	entries: LockProviderConfigEntry[],
): LockProviderConfigEntry[] {
	const key = (e: LockProviderConfigEntry) =>
		`${e.provider}|${e.configPath}|${e.keyPath.join(".")}`;
	return [...entries].sort((a, b) => key(a).localeCompare(key(b)));
}

export type {
	Lockfile,
	LockHookEntry,
	LockPluginEntry,
	LockProviderConfigEntry,
	LockSkillEntry,
	LockSource,
};
