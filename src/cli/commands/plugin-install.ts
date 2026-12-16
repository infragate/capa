import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  cpSync,
} from 'fs';
import { basename, dirname, join, resolve } from 'path';
import type { Capabilities, Skill, MCPServer, SourcePlugin, ResolvedPluginInfo, OAuth2Config, SubAgent } from '../../types/capabilities';
import type { UnifiedPluginManifest } from '../../types/plugin';
import type { Rule } from '../../types/rules';
import type { Hook } from '../../types/hooks';
import type { CapaDatabase } from '../../db/database';
import type { AuthenticatedFetch } from '../../shared/authenticated-fetch';
import { validatePluginDef, getPluginInstallId, pluginSourceOf } from '../../shared/plugin-source';
import {
  detectAndParseManifest,
  discoverPluginEntries,
  findPluginInDirectory,
  resolveNestedPluginById,
  resolvePluginServerDef,
  pluginRootVars,
  resolvePluginRootInString,
  resolveAgentPluginsServerDef,
  materializeCommandAsSkill,
  stripControlChars,
} from '../../shared/plugin-manifest';
import { getPluginDataId, getProjectPluginDataDir, getProjectPluginsDir } from '../../shared/plugin-paths';
import { getProvider, getProviderByPluginProviderId, resolveProviderId } from '../../shared/providers';
import { shellQuoteArg } from '../../shared/providers/hook-handlers';
import { getGitProvider } from '../../shared/git-providers/registry';
import { assertSafeRepoPath } from '../../shared/repo-file';
import { prepareSkillDir, recordManagedDir } from './install-tasks/helpers/skill-dest';
import {
  describeUnsafeCapabilityId,
  isSafeCapabilityId,
} from '../../shared/safe-id';
import { toCanonicalOrScopedHookOn } from '../utils/hooks/provider-map';
import { coalescePluginHook } from '../utils/hooks/plugin-hook-merge';
import {
  loadBlockedPhrases,
  checkBlockedPhrases,
  sanitizeContent,
  getAllowedCharacters,
  isTextFile,
  isBlockedPhrasesEnabled,
  isCharacterSanitizationEnabled,
  BlockedPhraseError,
} from '../../shared/skill-security';
import type { GetSnapshotResult, CachePlatform } from '../../shared/cache';
import { preserveResolvedVersion, type LockfileBuilder } from '../../shared/lockfile';
import type { LockPluginEntry } from '../../types/lockfile';
import { copySkillTree } from '../../shared/skill-copy';
import { acquireFileLock } from '../../shared/file-lock';

/** Join a plugin subpath under a snapshot, rejecting `..` / absolute escapes. */
export function resolvePluginManifestRoot(
  snapshotDir: string,
  subpath?: string | null,
): string {
  if (!subpath) return snapshotDir;
  return assertSafeRepoPath(snapshotDir, subpath);
}

/** Map plugin provider id to capa provider id for hook scoping. */
function pluginProviderToCapaId(provider: UnifiedPluginManifest['provider']): string {
  return getProviderByPluginProviderId(provider)?.id ?? 'claude-code';
}

/**
 * Copy a plugin out of its snapshot. Symlinks are replaced by what they point
 * to, which may be anywhere in the snapshot (e.g. GitLab's plugins link
 * `skills/<name>` to the repo's top-level `skills/`), so the copy stands alone.
 */
function copyPluginToStable(
  manifestRoot: string,
  pluginStablePath: string,
  snapshotRoot: string,
  onSkippedLink?: (relPath: string, reason: string) => void,
): void {
  mkdirSync(resolve(pluginStablePath, '..'), { recursive: true });
  copySkillTree({
    src: manifestRoot,
    dst: pluginStablePath,
    root: snapshotRoot,
    // No per-file cap, as with the old cpSync copy. Each directory is copied
    // at most once, so links can't multiply the size.
    maxFileBytes: Number.POSITIVE_INFINITY,
    onSkippedLink,
  });
}

/**
 * Hooks that read a plugin-root variable at runtime
 * (`process.env.CLAUDE_PLUGIN_ROOT`, `$CURSOR_PLUGIN_ROOT`) break once capa
 * writes them into project settings: harnesses only set it for hooks of an
 * installed plugin (#326). `${VAR}` placeholders were already expanded, so
 * any name left is such a read: set the variables in front of the command.
 * Exec form can't set env, so it becomes one shell command.
 */
export function withPluginRootEnv(
  command: string | undefined,
  args: string[] | undefined,
  pluginRoot: string,
): { command: string | undefined; args: string[] | undefined; setsRoot: boolean } {
  const values = command ? [command, ...(args ?? [])] : [];
  const read = pluginRootVars().filter((name) => values.some((v) => readsEnv(v, name)));
  if (!command || read.length === 0) {
    return { command, args, setsRoot: false };
  }
  const shellCommand = args?.length
    ? [command, ...args].map(shellQuoteArg).join(' ')
    : command;
  const root = shellQuoteArg(pluginRoot.replace(/\\/g, '/'));
  // `export` (not a `VAR=x cmd` prefix) so every command of a chain or pipe
  // sees it; the hook runs in its own shell, so nothing leaks past it.
  return {
    command: `${read.map((name) => `export ${name}=${root};`).join(' ')} ${shellCommand}`,
    args: undefined,
    setsRoot: true,
  };
}

/**
 * Runtime reads of the variable in the usual shells and runtimes. A bare
 * mention (`env | grep CLAUDE_PLUGIN_ROOT`) is data, not a read. The prefixes
 * end in a non-word char, so `PLUGIN_ROOT` never matches inside `CLAUDE_PLUGIN_ROOT`.
 */
function readsEnv(value: string, name: string): boolean {
  return (
    new RegExp(`(?:\\$\\{?|%|\\$env:|process\\.env\\.)${name}\\b`).test(value) ||
    new RegExp(`(?:process\\.env|environ|ENV)\\s*\\[\\s*['"]${name}['"]`).test(value) ||
    new RegExp(`(?:getenv|environ\\.get|Getenv)\\s*\\(\\s*['"]${name}['"]`).test(value)
  );
}

/**
 * Providers each plugin rule installs for (#381): a native rule goes to its
 * own active harnesses; a generic rule to every active harness that brought
 * none of its own (`undefined`, i.e. all, when none did). An empty list means
 * the rule has no harness here.
 */
export function pluginRuleProviders(
  rules: { providers?: string[] }[],
  providers: string[],
): (string[] | undefined)[] {
  const active = providers.map((id) => resolveProviderId(id) ?? id);
  const withNative = new Set(rules.flatMap((r) => r.providers ?? []));
  const generic = active.filter((id) => !withNative.has(id));
  return rules.map((r) => {
    if (r.providers) {
      return r.providers.filter((id) => active.length === 0 || active.includes(id));
    }
    return generic.length < active.length ? generic : undefined;
  });
}

/**
 * Claude Code runs project hooks through Git Bash on Windows and falls back
 * to PowerShell without it, where the `export` above doesn't parse.
 */
function windowsWithoutBash(): boolean {
  if (process.platform !== 'win32') return false;
  if (Bun.which('bash') || process.env.CLAUDE_CODE_GIT_BASH_PATH) return false;
  return !existsSync('C:\\Program Files\\Git\\bin\\bash.exe');
}

/** Owner label for skills declared in the capabilities file itself. */
const AUTHORED_SKILL_OWNER = '';

/** `base`, or `base-2`, `base-3`, ... when a skill already uses that id. */
function unusedSkillId(base: string, skills: Skill[], owners: Map<string, string>): string {
  const taken = (id: string) => owners.has(id) || skills.some((s) => s.id === id);
  let id = base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * Point a copied SKILL.md's `name` at the id it was installed under, so a
 * renamed skill doesn't show up under the other skill's name (Claude Code's
 * `/` menu uses `name`; the Agent Skills spec wants it to match the folder).
 */
export function setSkillMdName(skillMdPath: string, name: string): void {
  const text = readFileSync(skillMdPath, 'utf-8');
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let next: string;
  if (!fm) {
    next = `---\nname: ${name}\n---\n\n${text}`;
  } else if (/^name:.*$/m.test(fm[1]!)) {
    next = text.replace(fm[0], fm[0].replace(/^name:.*$/m, `name: ${name}`));
  } else {
    next = text.replace(/^---\r?\n/, (open) => `${open}name: ${name}\n`);
  }
  writeFileSync(skillMdPath, next, 'utf-8');
}

/** Records which source a stable plugin copy was made from. */
export const PLUGIN_STAMP_FILE = '.capa-plugin-stamp';

/** Transient sibling dirs used while swapping a plugin copy (`<id>.staging-…`, `<id>.old-…`). */
const PLUGIN_SWAP_DIR = /\.(staging|old)-\d+-\d+$/;

/** Leftover swap dirs older than this are treated as crashed and removed. */
const STALE_SWAP_DIR_MS = 60 * 60 * 1000;

/**
 * Materialize `manifestRoot` at `pluginStablePath` without exposing a
 * half-written tree. The capa server and the CLI both resolve plugins into the
 * same directory (e.g. a background re-resolve while `capa install` copies
 * plugin skills from it), so:
 *
 *  - A copy already made from the same source (`stamp`) is left untouched.
 *  - Otherwise the new tree is copied to a staging sibling and renamed into
 *    place, so readers see either the old or the new tree, never a partial one.
 */
export function ensureStablePluginCopy(
  manifestRoot: string,
  pluginStablePath: string,
  stamp: string,
  snapshotRoot: string = manifestRoot,
  onSkippedLink?: (relPath: string, reason: string) => void,
): boolean {
  if (readPluginStamp(pluginStablePath) === stamp) return false;

  const unique = `${process.pid}-${Date.now()}`;
  const staging = `${pluginStablePath}.staging-${unique}`;
  const old = `${pluginStablePath}.old-${unique}`;
  try {
    copyPluginToStable(manifestRoot, staging, snapshotRoot, onSkippedLink);
    writeFileSync(join(staging, PLUGIN_STAMP_FILE), stamp, 'utf-8');

    if (existsSync(pluginStablePath)) renameSync(pluginStablePath, old);
    try {
      renameSync(staging, pluginStablePath);
    } catch (err) {
      // Put the previous copy back rather than leaving no plugin tree at all.
      if (!existsSync(pluginStablePath) && existsSync(old)) {
        renameSync(old, pluginStablePath);
      }
      if (readPluginStamp(pluginStablePath) !== stamp) throw err;
      return false;
    }
    return true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
  }
}

/** Source stamp of a stable plugin copy, or null when missing/unstamped. */
export function readPluginStamp(pluginStablePath: string): string | null {
  try {
    return readFileSync(join(pluginStablePath, PLUGIN_STAMP_FILE), 'utf-8');
  } catch {
    return null;
  }
}

function isActiveSwapDir(dir: string): boolean {
  try {
    return Date.now() - statSync(dir).mtimeMs < STALE_SWAP_DIR_MS;
  } catch {
    return false;
  }
}

/**
 * Copy a skill directory with security checks: blocked phrases and character sanitization.
 * Throws BlockedPhraseError if any text file contains a blocked phrase.
 * @param allowedCharacters - null to skip sanitization
 */
function copySkillDirWithSecurity(
  srcSkillDir: string,
  destSkillDir: string,
  skillId: string,
  blockedPhrases: string[],
  allowedCharacters: string | null,
  pluginName?: string
): void {
  copySkillTree({
    src: srcSkillDir,
    dst: destSkillDir,
    handleFile: ({ relPath, srcPath, destPath }) => {
      const filename = relPath.split(/[/\\]/).pop() ?? '';

      if (isTextFile(filename)) {
        let content: string;
        try {
          content = readFileSync(srcPath, 'utf-8');
        } catch {
          writeFileSync(destPath, readFileSync(srcPath));
          return;
        }
        const check = checkBlockedPhrases(content, blockedPhrases);
        if (check.blocked) {
          throw new BlockedPhraseError(
            `Skill "${skillId}" blocked: file "${relPath}" contains forbidden phrase "${check.phrase}"`,
            skillId,
            relPath,
            check.phrase!,
            pluginName
          );
        }
        const output = allowedCharacters !== null
          ? sanitizeContent(content, allowedCharacters)
          : content;
        writeFileSync(destPath, output, 'utf-8');
      } else {
        writeFileSync(destPath, readFileSync(srcPath));
      }
    },
  });
}

export interface ResolvePluginsResult {
  mergedCapabilities: Capabilities;
  tempDirsToCleanup: string[];
  /** Non-fatal diagnostics surfaced after the listr2 task tree completes (e.g.
   * a per-client skill copy failed but the plugin itself resolved). Fatal
   * problems (clone failed, manifest missing, copy failed) throw instead so
   * the install task is marked as failed rather than silently skipping the
   * plugin. */
  warnings: string[];
  /** One message per declared plugin that failed to resolve and was skipped.
   * Each is also in `warnings`; use this list to tell failures apart. */
  failures: string[];
  /** Plugin skills that could not be copied, one message per cause and agent;
   * `count` is the number of skill installs that failed (not in `warnings`). */
  skillFailures: { messages: string[]; count: number; /** The messages caused by a blocked skills folder. */ setup?: string[] };
}

/**
 * Snapshot resolver injected from install.ts. Returns a stable on-disk path to
 * the repo content at a resolved commit SHA, plus the SHA itself.
 */
export type GetRepoSnapshotFn = (
  platform: CachePlatform,
  repoPath: string,
  authFetch: AuthenticatedFetch,
  opts?: { version?: string; ref?: string; pinnedSha?: string; noCache?: boolean; repoUrl?: string }
) => Promise<GetSnapshotResult>;

/**
 * Resolve all plugins from capabilities: snapshot, unpack, parse manifest, install skills and build merged capabilities.
 * Caller is responsible for cleaning up tempDirsToCleanup. Snapshot directories
 * returned by `getRepoSnapshot` are owned by the cache and must NOT be deleted.
 * @param capabilitiesFilePath - Path to capabilities file (for resolving blocked phrases file)
 */
export async function resolvePlugins(
  capabilities: Capabilities,
  projectPath: string,
  projectId: string,
  authFetch: AuthenticatedFetch,
  db: CapaDatabase,
  getRepoSnapshot: GetRepoSnapshotFn,
  capabilitiesFilePath: string,
  lockBuilder: LockfileBuilder,
  options: {
    noCache?: boolean;
    trackManaged?: boolean;
    pluginsBaseDir?: string;
    /** Override for `${PLUGIN_DATA}` dirs; defaults to `~/.capa/plugin-data/<projectId>/`. */
    pluginDataBaseDir?: string;
    /**
     * When true (default), copy each plugin skill into every provider's
     * project-local skills dir (e.g. `.claude/skills`, `.cursor/skills`).
     * Plugins are always unpacked under `~/.capa/plugins/<projectId>/`.
     *
     * Server-side effective-capabilities expansion must pass `false` so
     * `capa wrap` / configure never write provider files into the real
     * project — only `capa install` (and wrap's shadow-workspace install)
     * materialize project-local skill trees.
     */
    materializeProjectSkills?: boolean;
    /** Providers whose skills folder can't be written (already reported): their plugin skills are counted as not installed. */
    blockedSkillProviders?: Set<string>;
  } = {}
): Promise<ResolvePluginsResult> {
  const noCache = !!options.noCache;
  const trackManaged = options.trackManaged !== false;
  const materializeProjectSkills = options.materializeProjectSkills !== false;
  const plugins = capabilities.plugins ?? [];
  const mergedSkills: Skill[] = Array.isArray(capabilities.skills) ? [...capabilities.skills] : [];
  // Preserve all explicitly defined servers from the capabilities file; never drop them when merging plugin servers
  const mergedServers: MCPServer[] = Array.isArray(capabilities.servers) ? [...capabilities.servers] : [];
  const mergedTools = Array.isArray(capabilities.tools) ? [...capabilities.tools] : [];
  const mergedSubagents: SubAgent[] = Array.isArray(capabilities.subagents)
    ? [...capabilities.subagents]
    : [];
  const mergedHooks: Hook[] = Array.isArray(capabilities.hooks) ? [...capabilities.hooks] : [];
  const mergedRules: Rule[] = Array.isArray(capabilities.rules) ? [...capabilities.rules] : [];
  const resolvedPlugins: ResolvedPluginInfo[] = [];
  const tempDirs: string[] = [];
  const providers: string[] = capabilities.providers ?? [];
  if (providers.length === 0) {
    throw new Error('No providers configured. Resolve providers before calling resolvePlugins.');
  }

  // Same unpack root for install, wrap, and passthrough: ~/.capa/plugins/<projectId>/
  const pluginsBase = options.pluginsBaseDir ?? getProjectPluginsDir(projectId);
  const pluginDataBase = options.pluginDataBaseDir ?? getProjectPluginDataDir(projectId);
  const currentPluginIds = new Set<string>();
  // Declared plugins that failed this run: keep their existing copies for the
  // next successful resolve instead of sweeping them as undeclared.
  const failedPluginIds = new Set<string>();
  // `${PLUGIN_DATA}` dir names of every declared plugin, failed or not.
  const declaredDataIds = new Set<string>();
  const warnings: string[] = [];
  /** Skill copy failures grouped by agent and cause, so one cause is one line, not one per skill. */
  const skillCopyFailures = new Map<string, { client: string; message: string; ids: string[] }>();
  const failures: string[] = [];
  /** Plugin skills skipped for an agent whose skills folder is blocked. */
  const blockedSkips = new Map<string, string[]>();

  const registeredServerIds = new Set(mergedServers.map(s => s.id));
  const registeredSubagentIds = new Set(mergedSubagents.map((a) => a.id));
  const registeredHookIds = new Set(mergedHooks.map((h) => h.id));
  const registeredRuleIds = new Set(mergedRules.map((r) => r.id));

  // Map of user-declared `type: plugin` skills by id. We attach `sourcePlugin`
  // to these when a matching plugin manifest skill is found, and avoid auto-adding
  // a duplicate auto-merged entry for the same id.
  const userPluginSkills = new Map<string, Skill>();
  // Who installs each skill id. The capabilities file's own skills come
  // first, then plugins in the order they are listed; a later plugin never
  // overwrites an earlier owner's files (#330).
  const skillOwners = new Map<string, string>();
  for (const skill of mergedSkills) {
    if (skill.type === 'plugin') {
      userPluginSkills.set(skill.id, skill);
    } else {
      skillOwners.set(skill.id, AUTHORED_SKILL_OWNER);
    }
  }

  function installSkillTree(
    entryId: string,
    srcSkillDir: string,
    pluginName: string,
    renamed = false,
  ): void {
    if (!existsSync(join(srcSkillDir, 'SKILL.md'))) return;
    if (!isSafeCapabilityId(entryId)) {
      warnings.push(
        `Plugin "${pluginName}": skipping skill "${entryId}" — ${describeUnsafeCapabilityId('Skill', entryId)}`,
      );
      return;
    }

    // Real folders this skill was written to: agents can share one through a link.
    const seen = new Set<string>();
    for (const client of providers) {
      const providerEntry = getProvider(client);
      if (!providerEntry) continue;
      if (options.blockedSkillProviders?.has(client)) {
        blockedSkips.set(client, [...(blockedSkips.get(client) ?? []), entryId]);
        continue;
      }
      const skillsBaseDir = join(projectPath, providerEntry.skillsDir);
      let destSkillDir: string;
      try {
        destSkillDir = assertSafeRepoPath(skillsBaseDir, entryId);
      } catch {
        warnings.push(
          `Plugin "${pluginName}": skill "${entryId}" for ${client} resolves outside the skills directory; skipping.`,
        );
        continue;
      }
      try {
        // Never deletes a folder capa doesn't manage (a hand-written skill with the same id).
        const plan = prepareSkillDir({
          projectPath,
          dir: destSkillDir,
          sourceDir: srcSkillDir,
          managed: trackManaged ? db.getManagedFiles(projectId) : null,
          seen,
        });
        if (plan.action === 'exists') {
          warnings.push(
            `Skill "${entryId}" for ${client}: directory already exists at ${destSkillDir}; ` +
              `passthrough will not overwrite it. Delete it manually and retry.`,
          );
          continue;
        }
        if (plan.action === 'skip') {
          if (trackManaged && plan.reason === 'shared') recordManagedDir(db, projectId, projectPath, destSkillDir);
          continue;
        }
        mkdirSync(resolve(destSkillDir, '..'), { recursive: true });
        if (hasSecurity) {
          copySkillDirWithSecurity(
            srcSkillDir,
            destSkillDir,
            entryId,
            blockedPhrases,
            allowedCharacters,
            pluginName,
          );
        } else {
          try {
            cpSync(srcSkillDir, destSkillDir, { recursive: true });
          } catch {
            copySkillTree({ src: srcSkillDir, dst: destSkillDir });
          }
        }
        if (renamed) setSkillMdName(join(destSkillDir, 'SKILL.md'), entryId);
        if (trackManaged) {
          recordManagedDir(db, projectId, projectPath, destSkillDir);
        }
      } catch (err: any) {
        if (err instanceof BlockedPhraseError) {
          throw err;
        }
        const key = `${client} ${err.message}`;
        const group = skillCopyFailures.get(key) ?? { client, message: err.message, ids: [] as string[] };
        group.ids.push(entryId);
        skillCopyFailures.set(key, group);
      }
    }
  }

  // Security flags are per-plugin (options are global); set inside the loop.
  let hasSecurity = false;
  let blockedPhrases: string[] = [];
  let allowedCharacters: string | null = null;

  for (const pluginRef of plugins) {
    if (pluginRef.type !== 'git' && !getGitProvider(pluginRef.type)) continue;
    // An entry without a source still goes on to validatePluginDef, which reports it.
    const pluginLabel = pluginRef.id ?? pluginSourceOf(pluginRef.def) ?? `(${pluginRef.type} plugin)`;
    // Isolate per-plugin failures so one bad entry (marketplace repo root,
    // missing manifest, clone error, …) cannot wipe expansions from the rest.
    let pluginInstallId: string | undefined;
    let releasePluginLock: (() => void) | undefined;
    /** Stamp of a copy this resolver swapped in during this run (for failure cleanup). */
    let publishedStamp: string | undefined;
    // Skill-name claims before this entry, restored if it fails.
    const ownersSnap = new Map(skillOwners);
    const mergeSnap = {
      skills: mergedSkills.length,
      servers: mergedServers.length,
      tools: mergedTools.length,
      subagents: mergedSubagents.length,
      hooks: mergedHooks.length,
      rules: mergedRules.length,
      resolved: resolvedPlugins.length,
    };
    try {
      const validated = validatePluginDef(pluginRef);
      if ('error' in validated) {
        throw new Error(
          `Invalid plugin entry ${pluginLabel}: ${validated.error}`
        );
      }

      const { platform, repoPath, subpath, search, version, ref, repoUrl } = validated;
      // Keyed by the declared source rather than the plugin's own name, and
      // known before fetching so a failed resolve still keeps its data.
      const pluginDataId = getPluginDataId(
        pluginRef.id ?? search ?? basename(subpath || repoPath),
        JSON.stringify([platform, repoPath, subpath ?? '', search ?? '', pluginRef.id ?? '']),
      );
      declaredDataIds.add(pluginDataId);

      let snapshot: GetSnapshotResult;
      let previousLock: LockPluginEntry | null = null;
      try {
        previousLock = noCache
          ? null
          : lockBuilder.findPlugin({
              source: platform,
              repo: repoPath,
              subpath: subpath || null,
              requestedSearchName: search ?? null,
              requestedVersion: version ?? null,
              requestedRef: ref ?? null,
            });
        // ID-only marketplace plugins persist the nested directory they
        // discovered. A subpath lookup misses that pin, so fall back to the
        // stable install id before giving up the commit.
        if (!noCache && !previousLock && !subpath && !search && pluginRef.id) {
          previousLock = lockBuilder.findPluginForInstallId(
            getPluginInstallId(pluginRef.id),
            {
              source: platform,
              repo: repoPath,
              requestedVersion: version ?? null,
              requestedRef: ref ?? null,
            },
          );
        }
        // A git pin only holds for the clone URL it was resolved from.
        if (repoUrl && previousLock && previousLock.url !== repoUrl) previousLock = null;
        const pinnedSha = previousLock?.resolvedRef;
        snapshot = await getRepoSnapshot(platform, repoPath, authFetch, {
          version,
          ref,
          pinnedSha,
          noCache,
          repoUrl,
        });
      } catch (err: any) {
        throw new Error(
          `Failed to clone plugin ${repoUrl ?? repoPath}: ${err.message}`
        );
      }

    // Resolve the manifest root:
    //   • `search`  — walk the snapshot for a manifest dir matching the name.
    //   • `subpath` — exact path inside the repo (already provided by the user).
    //   • neither   — the repo root itself is the plugin; if that has no
    //                 manifest and the entry has an id, search the tree by id
    //                 (multi-plugin marketplace monorepos).
    let manifestRoot: string;
    let resolvedSubpath: string;
    let manifest: UnifiedPluginManifest | null;
    if (search) {
      const located = findPluginInDirectory(snapshot.snapshotDir, search, providers);
      if (!located) {
        const available = discoverPluginEntries(snapshot.snapshotDir, providers)
          .map((e) => e.manifestName || e.dirName)
          .filter(Boolean)
          .sort();
        const availableList = available.length > 0 ? available.join(', ') : 'none';
        throw new Error(
          `Plugin "${search}" not found in ${repoPath}.\n` +
          `    Available plugins: ${availableList}\n` +
          `    Tip: use \`subpath: <path>\` to pin an exact location, or @ to match either the directory name or the manifest's "name" field.`
        );
      }
      manifestRoot = resolvePluginManifestRoot(
        snapshot.snapshotDir,
        located.entry.subpath,
      );
      resolvedSubpath = located.entry.subpath;
      manifest = located.manifest;
    } else {
      manifestRoot = resolvePluginManifestRoot(snapshot.snapshotDir, subpath);
      if (subpath && !existsSync(manifestRoot)) {
        throw new Error(`Plugin subpath not found: "${subpath}" in ${repoPath}`);
      }
      resolvedSubpath = subpath;
      manifest = detectAndParseManifest(manifestRoot, providers);
      // Multi-plugin monorepos often only have a marketplace catalog at the
      // repo root. When the capa entry has an id, resolve via direct child
      // path or root marketplace.json (bounded — no full-tree walk).
      if (!manifest && !subpath && pluginRef.id) {
        const located = resolveNestedPluginById(
          snapshot.snapshotDir,
          pluginRef.id,
          providers,
        );
        if (located) {
          manifestRoot = resolvePluginManifestRoot(
            snapshot.snapshotDir,
            located.entry.subpath,
          );
          resolvedSubpath = located.entry.subpath;
          manifest = located.manifest;
        }
      }
      if (!manifest) {
        throw new Error(
          `No plugin manifest found in ${repoPath}${subpath ? `/${subpath}` : ''}.\n` +
          `    Expected one of: .claude-plugin/plugin.json, .cursor-plugin/plugin.json, plugin.json (Agent Plugins).` +
          (repoUrl
            ? `\n    Tip: if the plugin is not at the repository root, set def.subpath to its directory.`
            : pluginRef.id
            ? `\n    Tip: for monorepos, pin the plugin with "${repoPath}@${pluginRef.id}" or "${repoPath}::${pluginRef.id}".`
            : '')
        );
      }
    }

    // A name like "!!!" maps to an empty id, which would point the stable copy
    // at the shared plugins dir itself. Fall back to the source dir name.
    const installId =
      getPluginInstallId(pluginRef.id ?? manifest.name) ||
      getPluginInstallId(basename(resolvedSubpath || repoPath));
    if (!installId) {
      throw new Error(
        `Cannot derive a plugin id from "${pluginRef.id ?? manifest.name}"; set "id" on the plugin entry.`,
      );
    }
    pluginInstallId = installId;
    currentPluginIds.add(pluginInstallId);

    const pluginStablePath = resolve(join(pluginsBase, pluginInstallId));
    if (dirname(pluginStablePath) !== resolve(pluginsBase)) {
      throw new Error(`Refusing to use ${pluginStablePath} as a plugin copy: not a direct child of ${pluginsBase}`);
    }
    // Serialize resolvers of this plugin across processes (CLI install, the
    // server's background re-resolve, wrap). Everything below that reads the
    // stable copy is synchronous and runs while the lock is held.
    mkdirSync(pluginsBase, { recursive: true });
    releasePluginLock = await acquireFileLock(join(pluginsBase, `.${pluginInstallId}.lock`));
    // `copy-v2`: symlinks are dereferenced since #312. Older copies kept
    // broken relative links, so they are made again once.
    const stamp = `copy-v2|${platform}:${repoPath}@${snapshot.resolvedSha}:${resolvedSubpath || ''}`;
    try {
      const onSkippedLink = (relPath: string, reason: string) =>
        warnings.push(`Plugin "${pluginInstallId}": skipped symlink "${relPath}" (${reason}).`);
      if (ensureStablePluginCopy(manifestRoot, pluginStablePath, stamp, snapshot.snapshotDir, onSkippedLink)) {
        publishedStamp = stamp;
      }
    } catch (err: any) {
      throw new Error(
        `Failed to copy plugin ${pluginInstallId} to ${pluginStablePath}: ${err.message}`
      );
    }

    const lockPluginEntry: LockPluginEntry = {
      id: pluginInstallId,
      source: platform,
      repo: repoPath,
      ...(repoUrl && { url: repoUrl }),
      subpath: resolvedSubpath || null,
      requestedSearchName: search ?? null,
      requestedVersion: version ?? null,
      requestedRef: ref ?? null,
      resolvedRef: snapshot.resolvedSha,
      resolvedVersion: preserveResolvedVersion(snapshot, previousLock),
      manifestName: manifest.name,
      manifestVersion: manifest.version ?? null,
    };
    lockBuilder.upsertPlugin(lockPluginEntry);

    const refish = ref ?? version ?? 'HEAD';
    const gp = getGitProvider(platform);
    const host = gp?.host ?? `${platform}.com`;
    // Any other git host has no known web URL scheme, so link the clone URL.
    const repository = repoUrl
      ? repoUrl
      : resolvedSubpath
      ? `https://${host}/${repoPath}/tree/${refish}/${resolvedSubpath}`
      : `https://${host}/${repoPath}`;
    const sourcePlugin: SourcePlugin = {
      id: pluginInstallId,
      name: manifest.name,
      provider: manifest.provider,
    };
    const pluginSkillIds: string[] = [];
    /** Manifest skill id -> id it was installed under (differs after a name clash). */
    const installedSkillIds = new Map<string, string>();
    const pluginServerIds: string[] = [];
    const pluginSubagentIds: string[] = [];
    const pluginHookIds: string[] = [];
    const pluginRuleIds: string[] = [];
    const resolvedPluginInfo: ResolvedPluginInfo = {
      id: pluginInstallId,
      name: manifest.name,
      version: manifest.version,
      provider: manifest.provider,
      repository,
      skills: pluginSkillIds,
      serverIds: pluginServerIds,
      subagentIds: pluginSubagentIds,
      hookIds: pluginHookIds,
      ruleIds: pluginRuleIds,
    };
    resolvedPlugins.push(resolvedPluginInfo);

    const security = capabilities.options?.security;
    const blockPhrasesEnabled = isBlockedPhrasesEnabled(security);
    const sanitizeEnabled = isCharacterSanitizationEnabled(security);
    hasSecurity = blockPhrasesEnabled || sanitizeEnabled;
    blockedPhrases = blockPhrasesEnabled ? loadBlockedPhrases(security, capabilitiesFilePath) : [];
    allowedCharacters = sanitizeEnabled ? getAllowedCharacters(security) : null;

    if (manifest.skippedArtifacts?.length) {
      warnings.push(
        `Plugin "${manifest.name}" contains unsupported artifacts that were skipped: ${manifest.skippedArtifacts.join(', ')}`,
      );
    }
    for (const w of manifest.warnings ?? []) {
      warnings.push(`Plugin "${manifest.name}": ${w}`);
    }

    // Materialize legacy commands/ into skill dirs on the stable plugin copy
    const commandSkillEntries: { id: string; relativePath: string }[] = [];
    for (const cmd of manifest.commandEntries ?? []) {
      if (!isSafeCapabilityId(cmd.id)) {
        warnings.push(
          `Plugin "${manifest.name}": skipping command "${cmd.id}" — ${describeUnsafeCapabilityId('Command', cmd.id)}`,
        );
        continue;
      }
      let destDir: string;
      try {
        destDir = assertSafeRepoPath(join(pluginStablePath, '.capa-commands'), cmd.id);
      } catch {
        warnings.push(
          `Plugin "${manifest.name}": command "${cmd.id}" resolves outside the plugin copy; skipping.`,
        );
        continue;
      }
      if (materializeCommandAsSkill(pluginStablePath, cmd, destDir)) {
        commandSkillEntries.push({ id: cmd.id, relativePath: join('.capa-commands', cmd.id) });
      }
    }

    const allSkillEntries = [
      ...(manifest.skillEntries ?? []),
      ...commandSkillEntries,
    ];

    for (const entry of allSkillEntries) {
      if (!isSafeCapabilityId(entry.id)) {
        warnings.push(
          `Plugin "${manifest.name}": skipping skill "${entry.id}" — ${describeUnsafeCapabilityId('Skill', entry.id)}`,
        );
        continue;
      }
      const srcSkillDir = join(pluginStablePath, entry.relativePath);
      if (!existsSync(join(srcSkillDir, 'SKILL.md'))) continue;

      // First claim wins: the capabilities file's own skills, then plugins in
      // the order they are listed. A later plugin's skill with a taken name is
      // installed as "<plugin id>-<skill>" instead of overwriting it (#330).
      const owner = skillOwners.get(entry.id);
      const skillId =
        owner === undefined
          ? entry.id
          : unusedSkillId(`${pluginInstallId}-${entry.id}`, mergedSkills, skillOwners);
      if (owner !== undefined) {
        const kept =
          owner === AUTHORED_SKILL_OWNER
            ? `Plugin "${pluginInstallId}" also provides skill "${entry.id}", which the capabilities file already declares; "/${entry.id}" stays yours`
            : `Skill "${entry.id}" is provided by plugins "${owner}" and "${pluginInstallId}"; "/${entry.id}" is ${owner}'s`;
        const reorder =
          owner === AUTHORED_SKILL_OWNER
            ? ''
            : ` To make ${pluginInstallId}'s version "/${entry.id}", list it before "${owner}" in the capabilities file.`;
        warnings.push(`${kept}, and ${pluginInstallId}'s is installed as "/${skillId}".${reorder}`);
      }
      skillOwners.set(skillId, pluginInstallId);

      pluginSkillIds.push(skillId);
      installedSkillIds.set(entry.id, skillId);
      if (materializeProjectSkills) {
        installSkillTree(skillId, srcSkillDir, manifest.name, skillId !== entry.id);
      }

      const userEntry = skillId === entry.id ? userPluginSkills.get(entry.id) : undefined;
      if (userEntry) {
        userEntry.sourcePlugin = sourcePlugin;
        continue;
      }

      mergedSkills.push({
        id: skillId,
        type: 'plugin',
        // A renamed skill records where it lives inside the plugin.
        def: skillId === entry.id ? {} : { path: entry.relativePath.replace(/\\/g, '/') },
        sourcePlugin,
      });
    }

    for (const [serverKey, serverDef] of Object.entries(manifest.mcpServers)) {
      const config = pluginRef.servers?.[serverKey];
      const serverId = config?.as ?? serverKey;

      if (registeredServerIds.has(serverId)) {
        warnings.push(
          `Plugin server id "${serverId}" collides with an existing server; skipping. ` +
          `Rename with \`servers.${serverKey}.as\` in the plugin entry.`
        );
        continue;
      }
      let resolvedDef: ReturnType<typeof resolvePluginServerDef> & { cwd?: string };
      if (manifest.provider === 'agent-plugins') {
        const pluginDataPath = resolve(join(pluginDataBase, pluginDataId));
        try {
          resolvedDef = resolveAgentPluginsServerDef(serverDef, pluginStablePath, pluginDataPath);
          if (resolvedDef.cmd && resolvedDef.cwd) {
            // A `${PLUGIN_DATA}/…` cwd is already contained in the data dir,
            // so creating it creates the data dir too.
            const inData = serverDef.cwd?.startsWith('${PLUGIN_DATA}');
            mkdirSync(inData ? resolvedDef.cwd : pluginDataPath, { recursive: true });
            if (!inData && !existsSync(resolvedDef.cwd)) {
              warnings.push(
                `Plugin "${manifest.name}": server "${serverKey}" cwd ${resolvedDef.cwd} does not exist in the plugin.`,
              );
            }
          }
        } catch (err) {
          warnings.push(`Plugin "${manifest.name}": server "${serverKey}" skipped: ${(err as Error).message}`);
          continue;
        }
      } else {
        resolvedDef = { ...resolvePluginServerDef(serverDef, pluginStablePath), cwd: pluginStablePath };
      }
      registeredServerIds.add(serverId);
      pluginServerIds.push(serverId);

      if (resolvedDef.url) {
        mergedServers.push({
          id: serverId,
          type: 'mcp',
          def: {
            url: resolvedDef.url,
            headers: resolvedDef.headers,
            oauth2: resolvedDef.oauth2 as OAuth2Config | undefined,
          },
          sourcePlugin,
          sourcePluginServerKey: serverKey,
          displayName: serverKey,
          ...(config?.expose ? { expose: config.expose } : {}),
          ...(config?.tools ? { tools: config.tools } : {}),
        });
      } else if (resolvedDef.cmd) {
        mergedServers.push({
          id: serverId,
          type: 'mcp',
          def: {
            cmd: resolvedDef.cmd,
            args: resolvedDef.args,
            env: resolvedDef.env,
            cwd: resolvedDef.cwd,
          },
          sourcePlugin,
          sourcePluginServerKey: serverKey,
          displayName: serverKey,
          ...(config?.expose ? { expose: config.expose } : {}),
          ...(config?.tools ? { tools: config.tools } : {}),
        });
      }
    }

    const capaProviderId = pluginProviderToCapaId(manifest.provider);

    for (const agent of manifest.agentEntries ?? []) {
      if (!isSafeCapabilityId(agent.id)) {
        warnings.push(
          `Plugin "${manifest.name}": skipping subagent "${agent.id}" — ${describeUnsafeCapabilityId('Sub-agent', agent.id)}`,
        );
        continue;
      }
      if (registeredSubagentIds.has(agent.id)) {
        warnings.push(
          `Plugin subagent id "${agent.id}" collides with an existing subagent; skipping.`,
        );
        continue;
      }
      if (agent.droppedFrontmatterKeys.length > 0) {
        warnings.push(
          `Plugin agent "${agent.id}": frontmatter fields not mapped into capa subagents: ${agent.droppedFrontmatterKeys.join(', ')}`,
        );
      }
      registeredSubagentIds.add(agent.id);
      pluginSubagentIds.push(agent.id);
      // Follow renames: an agent's `handoff` may be installed as `<plugin>-handoff`.
      const skillIds = agent.skillIds
        .map((id) => installedSkillIds.get(id))
        .filter((id): id is string => id !== undefined);
      mergedSubagents.push({
        id: agent.id,
        description: agent.description,
        skills: skillIds,
        tools: [],
        ...(agent.nativeTools ? { nativeTools: agent.nativeTools } : {}),
        ...(agent.model ? { model: agent.model } : {}),
        instructions: agent.instructions || undefined,
        sourcePlugin,
      });
    }

    let hookIndex = 0;
    let absorbedHooks = 0;
    for (const hookEntry of manifest.hookEntries ?? []) {
      const targetProvider = hookEntry.targetProvider ?? capaProviderId;
      const indexHint = hookEntry.idHint || hookIndex;
      hookIndex++;

      // Prefer capa canonical events (SessionStart → sessionStart) so install
      // fans out via eventMap. Keep provider-scoped form only when unmapped.
      const on = toCanonicalOrScopedHookOn(
        targetProvider,
        hookEntry.event,
        hookEntry.matcher,
      );
      // Exec form (`command` + `args`) never goes through a shell, so paths
      // are expanded unquoted; the writer quotes them for shell-only providers.
      const resolved = withPluginRootEnv(
        hookEntry.command
          ? resolvePluginRootInString(hookEntry.command, pluginStablePath, {
              shellQuote: !hookEntry.args,
            })
          : undefined,
        hookEntry.args?.map((arg) => resolvePluginRootInString(arg, pluginStablePath)),
        pluginStablePath,
      );
      const { command, args } = resolved;
      if (resolved.setsRoot && windowsWithoutBash()) {
        warnings.push(
          `Plugin hook from "${manifest.name}" sets its plugin root variable with sh syntax; it needs Git Bash, which was not found. Without it ${getProvider(targetProvider)?.displayName ?? targetProvider} may run hooks in PowerShell and this hook will fail.`,
        );
      }
      const prompt = hookEntry.prompt
        ? resolvePluginRootInString(hookEntry.prompt, pluginStablePath, {
            shellQuote: true,
          })
        : undefined;
      const leftover = [command, ...(args ?? []), prompt]
        .join(' ')
        .match(/\$\{[A-Z0-9_]*PLUGIN_ROOT\}/);
      if (leftover) {
        warnings.push(
          `Plugin hook "${indexHint}" from "${manifest.name}" uses ${leftover[0]}, which capa does not know; it is left as written.`,
        );
      }

      // Sibling Claude/Cursor manifests often declare the same hook twice.
      // When rewritten bodies match, coalesce into one cross-provider entry.
      const candidate: Hook = {
        id: `plugin-${pluginInstallId}-${indexHint}`,
        on,
        type: hookEntry.type,
        command,
        ...(args ? { args } : {}),
        prompt,
        matcher: hookEntry.matcher,
        timeout: hookEntry.timeout,
        failClosed: hookEntry.failClosed,
        sequential: hookEntry.sequential,
        providers: [targetProvider],
        sourcePlugin,
      };
      if (coalescePluginHook(mergedHooks, pluginInstallId, candidate, targetProvider)) {
        absorbedHooks++;
        continue;
      }

      let hookId = candidate.id;
      if (registeredHookIds.has(hookId)) {
        hookId = `plugin-${pluginInstallId}-${targetProvider}-${indexHint}`;
        if (registeredHookIds.has(hookId)) {
          warnings.push(`Plugin hook id "${hookId}" collides with an existing hook; skipping.`);
          continue;
        }
        candidate.id = hookId;
      }
      if (hookEntry.matcher && /mcp__plugin_/i.test(hookEntry.matcher)) {
        warnings.push(
          `Plugin hook "${hookId}": matcher references plugin-scoped MCP tools (${hookEntry.matcher}); ` +
            `it may not fire after capa proxies MCP under its own server id.`,
        );
      }
      registeredHookIds.add(hookId);
      pluginHookIds.push(hookId);
      mergedHooks.push(candidate);
    }

    const ruleScopes = pluginRuleProviders(manifest.ruleEntries ?? [], providers);
    for (const [ruleIndex, ruleEntry] of (manifest.ruleEntries ?? []).entries()) {
      const ruleProviders = ruleScopes[ruleIndex];
      if (ruleProviders?.length === 0) continue;
      if (!isSafeCapabilityId(ruleEntry.id)) {
        warnings.push(
          `Plugin "${manifest.name}": skipping rule "${ruleEntry.id}" — ${describeUnsafeCapabilityId('Rule', ruleEntry.id)}`,
        );
        continue;
      }
      if (registeredRuleIds.has(ruleEntry.id)) {
        warnings.push(
          `Plugin rule id "${ruleEntry.id}" collides with an existing rule; skipping.`,
        );
        continue;
      }
      registeredRuleIds.add(ruleEntry.id);
      pluginRuleIds.push(ruleEntry.id);
      mergedRules.push({
        id: ruleEntry.id,
        type: 'inline',
        content: ruleEntry.content,
        description: ruleEntry.description,
        appliesTo: ruleEntry.appliesTo,
        alwaysApply: ruleEntry.alwaysApply,
        // Scoped only to avoid a second copy where a native rule exists, not
        // to hide it: a shared instructions file may show it to others.
        ...(ruleProviders ? { providers: ruleProviders, visibility: 'best-effort' as const } : {}),
        sourcePlugin,
      });
    }

    if (pluginRef.servers) {
      const manifestKeys = Object.keys(manifest.mcpServers);
      for (const configKey of Object.keys(pluginRef.servers)) {
        if (!manifest.mcpServers[configKey]) {
          const available = manifestKeys.length > 0
            ? `Available servers: ${manifestKeys.join(', ')}`
            : 'The plugin manifest declares no MCP servers.';
          warnings.push(
            `Plugin "${pluginInstallId}": servers config key "${configKey}" does not match any server in the plugin manifest. ${available}`
          );
        }
      }
    }

    if (
      installedSkillIds.size === 0 &&
      pluginServerIds.length === 0 &&
      pluginSubagentIds.length === 0 &&
      pluginHookIds.length === 0 &&
      absorbedHooks === 0 &&
      pluginRuleIds.length === 0
    ) {
      warnings.push(`Plugin "${manifest.name}" has nothing capa can install.`);
    }
    } catch (err: unknown) {
      if (err instanceof BlockedPhraseError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (pluginInstallId) {
        currentPluginIds.delete(pluginInstallId);
        failedPluginIds.add(pluginInstallId);
        lockBuilder.removePlugin(pluginInstallId);
        // Release the skill names this entry claimed, so a later plugin keeps
        // them. Restored from the snapshot: another entry may share this id.
        skillOwners.clear();
        for (const [id, owner] of ownersSnap) skillOwners.set(id, owner);
        mergedSkills.length = mergeSnap.skills;
        mergedServers.length = mergeSnap.servers;
        mergedTools.length = mergeSnap.tools;
        mergedSubagents.length = mergeSnap.subagents;
        mergedHooks.length = mergeSnap.hooks;
        mergedRules.length = mergeSnap.rules;
        resolvedPlugins.length = mergeSnap.resolved;
        for (const skill of mergedSkills) {
          if (skill.sourcePlugin?.id === pluginInstallId) {
            delete skill.sourcePlugin;
          }
        }
        registeredServerIds.clear();
        for (const server of mergedServers) registeredServerIds.add(server.id);
        registeredSubagentIds.clear();
        for (const agent of mergedSubagents) registeredSubagentIds.add(agent.id);
        registeredHookIds.clear();
        for (const hook of mergedHooks) registeredHookIds.add(hook.id);
        registeredRuleIds.clear();
        for (const rule of mergedRules) registeredRuleIds.add(rule.id);
        // Only remove a copy this resolver published and still owns (it holds
        // the plugin lock). A copy from another resolver, or one that was
        // already there before this failure, must survive.
        const partialDir = resolve(join(pluginsBase, pluginInstallId));
        if (publishedStamp && readPluginStamp(partialDir) === publishedStamp) {
          try {
            rmSync(partialDir, { recursive: true, force: true });
          } catch {
            // best-effort cleanup of a plugin tree this resolver published
          }
        }
      }
      const failure = `Plugin "${pluginLabel}" failed to resolve and was skipped: ${message}`;
      warnings.push(failure);
      failures.push(failure);
    } finally {
      releasePluginLock?.();
    }
  }

  for (const server of mergedServers) {
    if (!server.sourcePlugin) continue;
    currentPluginIds.add(server.sourcePlugin.id);
  }

  const pluginsDirFull = pluginsBase;
  if (existsSync(pluginsDirFull)) {
    const dirs = readdirSync(pluginsDirFull, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const toRemove = join(pluginsDirFull, d.name);
      // Another process may be mid-swap; only sweep swap dirs it abandoned.
      if (PLUGIN_SWAP_DIR.test(d.name) && isActiveSwapDir(toRemove)) continue;
      if (!currentPluginIds.has(d.name) && !failedPluginIds.has(d.name)) {
        try {
          rmSync(toRemove, { recursive: true, force: true });
        } catch (err) {
          console.warn(`Failed to clean up plugin directory: ${(err as Error).message}`);
        }
      }
    }
  }

  // Drop data dirs of plugins no longer declared. Only a full install sees the
  // project's whole plugin list (passthrough adds resolve a single plugin).
  if (trackManaged) {
    try {
      for (const d of readdirSync(pluginDataBase, { withFileTypes: true })) {
        if (!d.isDirectory() || declaredDataIds.has(d.name)) continue;
        rmSync(join(pluginDataBase, d.name), { recursive: true, force: true });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.warn(`Failed to clean up plugin data directories: ${(err as Error).message}`);
      }
    }
  }

  const mergedCapabilities: Capabilities = {
    ...capabilities,
    skills: mergedSkills,
    servers: mergedServers,
    tools: mergedTools,
    subagents: mergedSubagents.length > 0 ? mergedSubagents : capabilities.subagents,
    hooks: mergedHooks.length > 0 ? mergedHooks : capabilities.hooks,
    rules: mergedRules.length > 0 ? mergedRules : capabilities.rules,
    resolvedPlugins,
  };

  const skillFailures = { messages: [] as string[], count: 0 };
  for (const { client, message, ids } of skillCopyFailures.values()) {
    skillFailures.count += ids.length;
    if (ids.length === 1) {
      skillFailures.messages.push(`Failed to install skill "${ids[0]}" for ${client}: ${message}`);
    } else {
      // The bare message dedupes against the same failure from the core skills.
      skillFailures.messages.push(
        message,
        `${ids.length} plugin skill(s) not installed for ${client} because of the problem above: ${ids.join(", ")}`,
      );
    }
  }

  const setup: string[] = [];
  for (const [client, ids] of blockedSkips) {
    const line = `${ids.length} plugin skill(s) not installed for ${client} because of the problem above: ${ids.join(", ")}`;
    skillFailures.count += ids.length;
    skillFailures.messages.push(line);
    setup.push(line);
  }

  // Warnings carry plugin-supplied names and keys: strip terminal controls.
  return {
    mergedCapabilities,
    tempDirsToCleanup: tempDirs,
    warnings: warnings.map(stripControlChars),
    failures: failures.map(stripControlChars),
    skillFailures: {
      messages: skillFailures.messages.map(stripControlChars),
      count: skillFailures.count,
      setup: setup.map(stripControlChars),
    },
  };
}
