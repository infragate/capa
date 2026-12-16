import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'fs';
import { resolve } from 'path';
import { realInside, resolveInstallDest, sameRealPath } from '../../../../shared/install-path-guard';

export type SkillDirPlan =
  /** Write the skill into `dir` (an old capa-managed copy was removed). */
  | { action: 'write' }
  /** Another agent already wrote this folder this run: nothing to do. */
  | { action: 'skip'; reason: 'shared' }
  /** The skill's source is this folder (a local skill installed into its own folder): leave it. */
  | { action: 'skip'; reason: 'source' }
  /** The folder exists and this install doesn't track ownership (passthrough): leave it. */
  | { action: 'exists' };

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Get a skill folder ready to be written. In-project folder links are
 * followed, so the checks run on where the files really go:
 * - `seen` holds the real folders this skill was already written to; a
 *   second agent sharing that folder skips instead of failing "not managed".
 * - A source that is the destination is never deleted; one that contains
 *   the other is refused.
 * - An existing folder is removed only when capa manages it. `managed` rows
 *   are compared by real path, so rows written through a link still match.
 *   `managed: null` means ownership isn't tracked (passthrough).
 */
export function prepareSkillDir(opts: {
  projectPath: string;
  dir: string;
  sourceDir?: string | null;
  managed: string[] | null;
  seen: Set<string>;
}): SkillDirPlan {
  const real = resolveInstallDest(opts.projectPath, opts.dir);
  for (const done of opts.seen) {
    if (sameRealPath(done, real)) return { action: 'skip', reason: 'shared' };
  }
  if (opts.sourceDir) {
    const src = realOrSelf(opts.sourceDir);
    if (sameRealPath(src, real)) return { action: 'skip', reason: 'source' };
    if (realInside(real, src) || realInside(src, real)) {
      throw new Error(
        `Can't install into ${opts.dir}: it overlaps the skill's own source folder (${opts.sourceDir}). ` +
          `Move the source out of the skills folder, or point the link somewhere else.`,
      );
    }
  }
  if (existsSync(real)) {
    if (opts.managed === null) return { action: 'exists' };
    const lexical = resolve(opts.dir);
    const owned = opts.managed.some((m) => resolve(m) === lexical || sameRealPath(realOrSelf(m), real));
    if (!owned) {
      throw new Error(
        `Directory already exists and is not managed by capa: ${opts.dir}\n` +
          `Please delete it manually and run "capa install" again.`,
      );
    }
    rmSync(real, { recursive: true, force: true });
    // The skill folder itself may be a link: keep it pointing at a folder.
    if (lstatSync(opts.dir, { throwIfNoEntry: false })?.isSymbolicLink()) mkdirSync(real, { recursive: true });
  }
  opts.seen.add(real);
  return { action: 'write' };
}
