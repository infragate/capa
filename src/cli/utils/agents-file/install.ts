import { existsSync, readFileSync, realpathSync } from 'fs';
import { dirname, posix, relative, resolve, sep, win32 } from 'path';
import { canonicalizePath, isPathInside } from '../../../shared/paths';
import type { AgentFileConfig, SecurityOptions } from '../../../types/capabilities';
import {
  loadBlockedPhrases,
  checkBlockedPhrases,
  sanitizeContent,
  getAllowedCharacters,
  isBlockedPhrasesEnabled,
  isCharacterSanitizationEnabled,
  throwBlockedPhrase,
} from '../../../shared/skill-security';
import { getAllProviders, getProvider } from '../../../shared/providers';
import { allIsolatedInstructionFilenames, computeInstructionLayout } from '../rules-placement';
import { fetchRepoFile } from '../../../shared/repo-file';
import { taskLog } from '../../ui';
import {
  renderAgentInstructionSnippets,
  clearAgentInstructionSnippets as stripAgentInstructionSnippetsFromContent,
  clearCapaSnippetMarkers,
  fileHasManagedAgentInstructions,
  sanitizeAgentSourceContent,
  fileHasCapaInstructionsMarkers,
} from './snippets';
import { readMdFile, writeMdFile, deleteMdFile } from './md-io';
import {
  fetchRemoteContent,
  detectRepoCoordsFromRawUrl,
  resolveRepoSnippet,
  type RepoFetchContext,
} from './remote';
import { instructionTargetsResolvingTo } from './source-guard';

/** Resolve authored paths without treating the config directory as the project root. */
function resolveInstructionSource(projectPath: string, configPath: string, sourceRoot: string, storedPath: string): string {
  if (posix.isAbsolute(storedPath) || win32.isAbsolute(storedPath) || /^[a-zA-Z]:/.test(storedPath)) {
    throw new Error(`Invalid instruction path "${storedPath}": absolute paths are not allowed.`);
  }
  const candidate = resolve(dirname(configPath), storedPath.replace(/\\/g, '/'));
  const trustedRoot = canonicalizePath(sourceRoot);
  // A shadow can reach the source through its linked tree or use the real config path.
  if (!isPathInside(candidate, projectPath) && !isPathInside(candidate, sourceRoot) && !isPathInside(candidate, trustedRoot)) {
    throw new Error(`Instruction source "${storedPath}" is outside the project.`);
  }
  if (existsSync(candidate) && !isPathInside(realpathSync(candidate), trustedRoot)) {
    throw new Error(`Instruction source "${storedPath}" resolves outside the project through a symlink.`);
  }
  return candidate;
}

const UNIVERSAL_AGENTS_FILENAME = 'AGENTS.md';

/**
 * Reserved marker id for the optional base content seeded by `agents.base`.
 */
const BASE_BLOCK_ID = '__base__';

/**
 * Determine which agent instruction filenames to manage based on the active providers.
 * Each provider declares the instructions filename it reads (e.g. `AGENTS.md` for
 * most universal-spec providers, `CLAUDE.md` for Claude Code, `replit.md` for Replit).
 * A provider with an `isolatedFilename` (Gemini CLI → `GEMINI.md`) reads that file
 * instead whenever another active provider shares its default filename.
 *
 * Only filenames read by an active provider are returned — capa never writes a
 * file that no configured provider will read. When no providers are passed (e.g. a
 * fresh `capa clean` with no record of a previous install), we fall back to the
 * union across the entire registry so legacy artefacts can still be cleaned up.
 */
export function getTargetFilenames(providers: string[]): string[] {
  const filenames = new Set<string>();
  if (providers.length > 0) {
    for (const filename of computeInstructionLayout(providers).files.keys()) {
      filenames.add(filename);
    }
  } else {
    for (const p of getAllProviders()) {
      if (p.instructions) filenames.add(p.instructions.filename);
    }
    for (const name of allIsolatedInstructionFilenames()) filenames.add(name);
  }
  if (filenames.size === 0) {
    filenames.add(UNIVERSAL_AGENTS_FILENAME);
  }
  return [...filenames];
}

/**
 * Filenames capa may have written for the given providers under any layout:
 * the current targets plus every isolated filename, which stops being a
 * target when isolation switches off.
 */
function getCleanupFilenames(providers: string[]): string[] {
  return [...new Set([...getTargetFilenames(providers), ...allIsolatedInstructionFilenames()])];
}

function applyConfigToFile(
  projectPath: string,
  filename: string,
  hasBase: boolean,
  snippetBodies: Map<string, string>,
  forceMaterialize: boolean,
): boolean {
  const existing = readMdFile(projectPath, filename);
  if (
    !forceMaterialize &&
    existing !== '' &&
    !fileHasCapaInstructionsMarkers(existing)
  ) {
    return false;
  }

  const snippets: Array<{ id: string; body: string }> = [];

  if (hasBase) {
    const baseBody = snippetBodies.get(BASE_BLOCK_ID);
    if (baseBody === undefined) {
      throw new Error(
        `Internal error: hasBase=true but no '${BASE_BLOCK_ID}' entry in snippetBodies.`
      );
    }
    snippets.push({ id: BASE_BLOCK_ID, body: baseBody });
  }

  for (const [id, body] of snippetBodies.entries()) {
    if (id === BASE_BLOCK_ID) continue;
    snippets.push({ id, body });
  }

  const content = renderAgentInstructionSnippets(existing, snippets);

  if (content.trim() === '') {
    deleteMdFile(projectPath, filename);
    return true;
  }
  writeMdFile(projectPath, filename, content);
  return true;
}

/**
 * Strip agent snippets from isolated files that are no longer targets (e.g.
 * `GEMINI.md` after Gemini stops sharing `AGENTS.md`), deleting files left empty.
 */
function removeStaleIsolatedSnippets(projectPath: string, targetFiles: string[]): void {
  const targets = new Set(targetFiles);
  for (const filename of allIsolatedInstructionFilenames()) {
    if (targets.has(filename)) continue;
    const existing = readMdFile(projectPath, filename);
    if (existing === '' || !fileHasManagedAgentInstructions(existing)) continue;
    const cleaned = stripAgentInstructionSnippetsFromContent(existing);
    if (cleaned.trim() === '') {
      deleteMdFile(projectPath, filename);
      taskLog(`  ✓ Removed ${filename} (no longer read by an active provider)`);
    } else {
      writeMdFile(projectPath, filename, cleaned + '\n');
      taskLog(`  ✓ Cleared agent instruction snippets from ${filename}`);
    }
  }
}

/** Remove agent instruction blocks from target files (rules / sub-agent blocks stay). */
export function cleanAgentInstructionSnippets(
  projectPath: string,
  providers: string[],
): number {
  let removed = 0;
  for (const filename of getCleanupFilenames(providers)) {
    const existing = readMdFile(projectPath, filename);
    if (existing === '') continue;
    if (!fileHasManagedAgentInstructions(existing)) continue;

    const cleaned = stripAgentInstructionSnippetsFromContent(existing);
    removed++;
    if (cleaned.trim() === '') {
      deleteMdFile(projectPath, filename);
      taskLog(`  ✓ Removed ${filename} (no remaining content)`);
    } else {
      writeMdFile(projectPath, filename, cleaned + '\n');
      taskLog(`  ✓ Cleared agent instruction snippets from ${filename}`);
    }
  }
  return removed;
}

export async function installAgentsFile(
  projectPath: string,
  config: AgentFileConfig,
  providers: string[],
  security?: SecurityOptions,
  capabilitiesFilePath?: string,
  ctx: RepoFetchContext = {}
): Promise<void> {
  const targetFiles = getTargetFilenames(providers);

  const blockedEnabled = isBlockedPhrasesEnabled(security);
  const sanitizeEnabled = isCharacterSanitizationEnabled(security);
  const blockedPhrases = blockedEnabled && capabilitiesFilePath
    ? loadBlockedPhrases(security, capabilitiesFilePath)
    : [];
  const allowedCharacters = sanitizeEnabled ? getAllowedCharacters(security) : null;

  function prepareSnippetBody(content: string, sourceLabel: string): string {
    let prepared = sanitizeAgentSourceContent(content);
    if (blockedEnabled && blockedPhrases.length > 0) {
      const check = checkBlockedPhrases(prepared, blockedPhrases);
      if (check.blocked) {
        throwBlockedPhrase(sourceLabel, '(agents)', check.phrase!);
      }
    }
    if (sanitizeEnabled && allowedCharacters !== null) {
      prepared = sanitizeContent(prepared, allowedCharacters);
    }
    return prepared;
  }

  const snippetBodies = new Map<string, string>();
  /** Target file -> the local source it is a link to (agents.base or a snippet). */
  const targetIsSource = new Map<string, string>();
  const noteSourceTargets = (sourcePath: string, label: string) => {
    const rel = relative(projectPath, sourcePath).split(sep).join('/') || sourcePath;
    for (const t of instructionTargetsResolvingTo(projectPath, sourcePath, targetFiles)) {
      targetIsSource.set(t, `${label} (${rel})`);
    }
  };

  if (config.base) {
    let baseContent: string;
    const baseType = config.base.type ?? (config.base.ref ? 'remote' : undefined);

    if (baseType === 'local') {
      if (!config.base.path) {
        throw new Error(
          `agents.base with type 'local' requires a "path" field (e.g. "path: ./docs/AGENTS-base.md").`
        );
      }
      if (!capabilitiesFilePath) {
        throw new Error(
          `agents.base type 'local' requires the capabilities file path to resolve relative paths.`
        );
      }
      const resolvedPath = resolveInstructionSource(projectPath, capabilitiesFilePath, ctx.sourceProjectPath ?? projectPath, config.base.path);
      if (!existsSync(resolvedPath)) {
        throw new Error(
          `agents.base local file not found: ${resolvedPath} (resolved from path "${config.base.path}")`
        );
      }
      noteSourceTargets(resolvedPath, 'agents.base');
      taskLog(`  Using base agents file from ${resolvedPath}`);
      baseContent = readFileSync(resolvedPath, 'utf8');
    } else if (baseType === 'github' || baseType === 'gitlab') {
      if (!config.base.def?.repo) {
        throw new Error(
          `agents.base with type '${baseType}' requires a "def.repo" field ` +
          `(e.g. "owner/repo@AGENTS.md").`
        );
      }
      if (!ctx.authFetch || !ctx.getRepoSnapshot) {
        throw new Error(
          `Cannot resolve ${baseType} agents.base — repo snapshot resolver is not configured. ` +
          `This is a bug; please report it.`
        );
      }
      taskLog(`  Fetching base agents file from ${baseType}:${config.base.def.repo}`);
      const result = await fetchRepoFile(
        baseType,
        config.base.def.repo,
        ctx.getRepoSnapshot,
        ctx.authFetch,
        { noCache: ctx.noCache }
      );
      baseContent = result.content;
    } else if (config.base.ref) {
      const repoCoords = detectRepoCoordsFromRawUrl(config.base.ref);
      if (repoCoords && ctx.authFetch && ctx.getRepoSnapshot) {
        taskLog(
          `  Fetching base agents file from ${repoCoords.platform}:${repoCoords.repoString} ` +
          `(detected from raw URL)`
        );
        const result = await fetchRepoFile(
          repoCoords.platform,
          repoCoords.repoString,
          ctx.getRepoSnapshot,
          ctx.authFetch,
          { noCache: ctx.noCache }
        );
        baseContent = result.content;
      } else {
        taskLog(`  Fetching base agents file from ${config.base.ref}`);
        baseContent = await fetchRemoteContent(config.base.ref, {
          authFetch: ctx.authFetch,
          sourceLabel: 'agents.base',
        });
      }
    } else {
      throw new Error(
        `agents.base requires a "ref" URL, "type: local" with "path", or "type: github/gitlab" ` +
        `with a "def.repo" field.`
      );
    }

    snippetBodies.set(BASE_BLOCK_ID, prepareSnippetBody(baseContent, 'agents:base'));
  }

  for (const snippet of config.additional ?? []) {
    let resolvedId: string;
    let body: string;

    if (snippet.type === 'inline') {
      if (!snippet.id) throw new Error(`Agent inline snippet is missing an "id" field.`);
      if (!snippet.content) throw new Error(`Agent snippet "${snippet.id}" is type 'inline' but has no content.`);
      resolvedId = snippet.id;
      body = snippet.content;
    } else if (snippet.type === 'remote') {
      if (!snippet.id) throw new Error(`Agent remote snippet is missing an "id" field.`);
      if (!snippet.url) throw new Error(`Agent snippet "${snippet.id}" is type 'remote' but has no url.`);
      resolvedId = snippet.id;

      const repoCoords = detectRepoCoordsFromRawUrl(snippet.url);
      if (repoCoords && ctx.authFetch && ctx.getRepoSnapshot) {
        taskLog(
          `  Fetching remote snippet "${resolvedId}" from ${repoCoords.platform}:${repoCoords.repoString} ` +
          `(detected from raw URL)`
        );
        const result = await fetchRepoFile(
          repoCoords.platform,
          repoCoords.repoString,
          ctx.getRepoSnapshot,
          ctx.authFetch,
          { noCache: ctx.noCache }
        );
        body = result.content;
      } else {
        taskLog(`  Fetching remote snippet "${resolvedId}" from ${snippet.url}`);
        body = await fetchRemoteContent(snippet.url, {
          authFetch: ctx.authFetch,
          sourceLabel: `agents snippet "${resolvedId}"`,
        });
      }
    } else if (snippet.type === 'local') {
      if (!snippet.id) throw new Error(`Agent local snippet is missing an "id" field.`);
      if (!snippet.path) {
        throw new Error(
          `Agent snippet "${snippet.id}" is type 'local' but has no "path" field ` +
            `(e.g. "path: ./docs/team.md").`,
        );
      }
      if (!capabilitiesFilePath) {
        throw new Error(
          `Agent snippet "${snippet.id}" type 'local' requires the capabilities file path to resolve relative paths.`,
        );
      }
      resolvedId = snippet.id;
      const resolvedPath = resolveInstructionSource(projectPath, capabilitiesFilePath, ctx.sourceProjectPath ?? projectPath, snippet.path);
      if (!existsSync(resolvedPath)) {
        throw new Error(
          `Agent snippet "${snippet.id}" local file not found: ${resolvedPath} ` +
            `(resolved from path "${snippet.path}")`,
        );
      }
      noteSourceTargets(resolvedPath, `agents snippet "${snippet.id}"`);
      taskLog(`  Reading local snippet "${resolvedId}" from ${resolvedPath}`);
      body = readFileSync(resolvedPath, 'utf8');
    } else if (snippet.type === 'github' || snippet.type === 'gitlab') {
      const resolved = await resolveRepoSnippet(snippet.type, snippet, ctx);
      resolvedId = resolved.id;
      body = resolved.body;
    } else {
      throw new Error(`Unknown agent snippet type: ${(snippet as any).type}`);
    }

    snippetBodies.set(resolvedId, prepareSnippetBody(body, `agents:${resolvedId}`));
  }

  const hasContent = !!config.base || (config.additional?.length ?? 0) > 0;
  if (!hasContent) {
    cleanAgentInstructionSnippets(projectPath, providers);
    return;
  }

  const hasBase = !!config.base;
  const forceMaterialize = ctx.forceMaterialize === true;
  const isolatedNames = new Set(allIsolatedInstructionFilenames());
  let updatedAny = false;
  const linkedProblems: string[] = [];
  for (const filename of targetFiles) {
    const source = targetIsSource.get(filename);
    if (source) {
      // The file is a link to one of its own sources. With nothing else to
      // add it is already in place; otherwise capa would rewrite the source.
      if (snippetBodies.size <= 1) {
        taskLog(`  · ${filename} is a link to ${source}, so it is already in place`);
      } else {
        const extra = snippetBodies.size - 1;
        linkedProblems.push(
          `${filename} is a link to ${source}, so capa left it alone. ` +
            `It can't add ${extra} more instruction block(s) to it without rewriting your source file. ` +
            `Point the source at a different file, or make ${filename} a real file.`,
        );
      }
      continue;
    }
    let applied: boolean;
    try {
      applied = applyConfigToFile(projectPath, filename, hasBase, snippetBodies, forceMaterialize);
    } catch (err: unknown) {
      // One file that can't be written (e.g. a link to another file) doesn't stop the others.
      linkedProblems.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (applied) {
      updatedAny = true;
      taskLog(`  ✓ ${filename} updated`);
    } else if (isolatedNames.has(filename)) {
      taskLog(
        `  ⚠ Skipped ${filename}: it has user content without capa markers, so its readers ` +
          'will not receive agent instructions. Add a capa marker or move the content.',
      );
    }
  }
  removeStaleIsolatedSnippets(projectPath, targetFiles);
  for (const pid of providers) {
    const { legacyFilename, legacyFilenameHint } = getProvider(pid)?.instructions ?? {};
    if (legacyFilename && legacyFilenameHint && readMdFile(projectPath, legacyFilename).trim() !== '') {
      taskLog(`  ⚠ ${legacyFilename} still has your own content. ${legacyFilenameHint}`);
    }
  }
  if (linkedProblems.length > 0) throw new Error(linkedProblems.join('\n'));
  if (!updatedAny && !ctx.quiet) {
    taskLog(
      '  · Skipped agent instruction files (existing user-owned content, no capa markers)',
    );
  }
}

/**
 * Remove all capa-managed blocks from every target agent instructions file.
 * Deletes a file entirely if it becomes empty after cleaning.
 */
export function cleanAgentsFile(projectPath: string, providers: string[]): void {
  const targetFiles = getCleanupFilenames(providers);

  for (const filename of targetFiles) {
    const content = readMdFile(projectPath, filename);
    if (content === '') continue;

    const cleaned = clearCapaSnippetMarkers(content);

    if (cleaned.trim() === '') {
      deleteMdFile(projectPath, filename);
      taskLog(`  ✓ Removed ${filename} (was entirely capa-managed)`);
    } else {
      writeMdFile(projectPath, filename, cleaned + '\n');
      taskLog(`  ✓ Removed capa snippets from ${filename}`);
    }
  }
}
