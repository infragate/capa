import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'fs';
import { join, relative, resolve } from 'path';
import type { CapaDatabase } from '../../../../db/database';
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
 * The real folder `dir` reaches through an in-project folder link, or null
 * when no link is on the way (a symlinked parent of the project itself, like
 * /tmp on macOS, doesn't count). Throws when the path is refused.
 */
export function linkedRealPath(projectPath: string, dir: string): string | null {
  const real = resolveInstallDest(projectPath, dir);
  const expected = join(realOrSelf(projectPath), relative(resolve(projectPath), resolve(dir)));
  return sameRealPath(real, expected) ? null : real;
}

/**
 * Whether capa may replace or delete `dir`. Through a folder link that needs
 * a row for the real folder the link reaches now, recorded when capa wrote
 * it: a link retargeted later (at a hand-written skill, say) doesn't hand
 * that folder to capa. Without a link, a row for the path itself.
 */
export function managedOwns(projectPath: string, dir: string, managed: string[]): boolean {
  let linked: string | null;
  try {
    linked = linkedRealPath(projectPath, dir);
  } catch {
    return false;
  }
  const want = linked ?? resolve(dir);
  return managed.some((m) => (linked ? sameRealPath(resolve(m), want) : resolve(m) === want));
}

/** Record `dir` as managed, plus the real folder when it is reached through a link (see {@link managedOwns}). */
export function recordManagedDir(db: CapaDatabase, projectId: string, projectPath: string, dir: string): void {
  db.addManagedFile(projectId, dir);
  const linked = linkedRealPath(projectPath, dir);
  if (linked) db.addManagedFile(projectId, linked);
}

/** Drop the rows {@link recordManagedDir} wrote for `dir`. */
export function forgetManagedDir(db: CapaDatabase, projectId: string, projectPath: string, dir: string): void {
  db.removeManagedFile(projectId, dir);
  try {
    const linked = linkedRealPath(projectPath, dir);
    if (linked) db.removeManagedFile(projectId, linked);
  } catch {}
}

/**
 * Get a skill folder ready to be written. In-project folder links are
 * followed, so the checks run on where the files really go:
 * - `seen` holds the real folders this skill was already written to; a
 *   second agent sharing that folder skips instead of failing "not managed".
 * - A source that is the destination is never deleted; one that contains
 *   the other is refused.
 * - An existing folder is removed only when capa manages it. `managed` rows
 *   are checked with {@link managedOwns}.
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
    if (!managedOwns(opts.projectPath, opts.dir, opts.managed)) {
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
