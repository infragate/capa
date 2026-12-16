import { basename } from 'path';
import { detectCapabilitiesFile } from '../../shared/paths';
import { loadLockfile, resolveLockfileLocation } from '../../shared/lockfile';
import type { Lockfile } from '../../types/lockfile';
import { error, info, ExitCode } from '../ui';
import { installCommand } from './install';

export const NO_PROJECT_MESSAGE =
  'capa upgrade now upgrades this project\'s capabilities. To update capa itself, run "capa update".';

type Kind = 'skill' | 'plugin' | 'hook';

interface Entry {
  kind: Kind;
  id: string;
  requestedVersion: string | null;
  requestedRef: string | null;
  resolvedRef: string | null;
  resolvedVersion: string | null;
  bodySha256?: string;
}

export interface UpgradeSummary {
  upgraded: { kind: Kind; id: string; from: string; to: string }[];
  unchanged: number;
  pinned: { kind: Kind; id: string; pin: string }[];
}

const TAG_VERSION = /^v?\d+\.\d+\.\d+([-+].*)?$/;

function entries(lock: Lockfile | null): Map<string, Entry> {
  const out = new Map<string, Entry>();
  if (!lock) return out;
  for (const s of lock.skills) out.set(s.id, { ...s, kind: 'skill' });
  for (const p of lock.plugins) out.set(p.id, { ...p, kind: 'plugin' });
  for (const h of lock.hooks ?? []) out.set(h.id, { ...h, kind: 'hook' });
  return out;
}

/** Ids requested on the command line that have no pin in the lock. */
export function unknownLockIds(lock: Lockfile | null, ids: string[]): string[] {
  const known = entries(lock);
  return ids.filter((id) => !known.has(id));
}

function formatPin(e: Entry): string {
  const label = e.resolvedVersion ?? e.requestedVersion;
  const id = e.resolvedRef ? e.resolvedRef.slice(0, 7) : e.bodySha256 ? `body ${e.bodySha256.slice(0, 7)}` : '?';
  return label ? `${label} (${id})` : id;
}

/**
 * Diff the lock before and after an upgrade. Entries hard pinned in the
 * capabilities file (a `ref` sha or a tag `version`) are reported as pinned.
 */
export function summarizeUpgrade(
  before: Lockfile | null,
  after: Lockfile | null,
  ids?: string[],
): UpgradeSummary {
  const old = entries(before);
  const summary: UpgradeSummary = { upgraded: [], unchanged: 0, pinned: [] };
  for (const e of entries(after).values()) {
    if (ids && !ids.includes(e.id)) continue;
    if (e.requestedRef || (e.requestedVersion && TAG_VERSION.test(e.requestedVersion))) {
      const pin = e.requestedRef ? `ref ${e.requestedRef.slice(0, 7)}` : `version ${e.requestedVersion}`;
      summary.pinned.push({ kind: e.kind, id: e.id, pin });
      continue;
    }
    const prev = old.get(e.id);
    if (prev && prev.resolvedRef === e.resolvedRef && prev.bodySha256 === e.bodySha256) {
      summary.unchanged++;
    } else {
      summary.upgraded.push({ kind: e.kind, id: e.id, from: prev ? formatPin(prev) : 'new', to: formatPin(e) });
    }
  }
  return summary;
}

export function formatUpgradeSummary(s: UpgradeSummary, capabilitiesFileName: string): string[] {
  const width = Math.max(0, ...[...s.upgraded, ...s.pinned].map((r) => r.id.length));
  return [
    `Upgraded ${s.upgraded.length}, unchanged ${s.unchanged}, pinned ${s.pinned.length}`,
    ...s.upgraded.map((r) => `  ${r.kind.padEnd(6)}  ${r.id.padEnd(width)}  ${r.from} -> ${r.to}`),
    ...s.pinned.map((r) => `  pinned  ${r.id.padEnd(width)}  ${r.pin} (set in ${capabilitiesFileName})`),
  ];
}

export async function upgradeCommand(
  ids: string[],
  opts: { envFile?: string | boolean; provider?: string } = {},
): Promise<void> {
  const projectPath = process.cwd();
  const capabilitiesFile = await detectCapabilitiesFile(projectPath);
  if (!capabilitiesFile) {
    error(NO_PROJECT_MESSAGE);
    process.exit(ExitCode.USER_ERROR);
  }
  const location = resolveLockfileLocation(projectPath, { config: capabilitiesFile });
  const before = await loadLockfile(projectPath, location);

  // No lock yet: nothing is pinned, so this is a plain install.
  const scoped = before && ids.length > 0 ? ids : undefined;
  if (scoped) {
    const unknown = unknownLockIds(before, scoped);
    if (unknown.length > 0) {
      const known = [...entries(before).keys()].sort();
      error(`Not in the lock: ${unknown.join(', ')}`);
      error(known.length > 0 ? `Ids in the lock: ${known.join(', ')}` : 'The lock has no pinned ids.');
      process.exit(ExitCode.USER_ERROR);
    }
  }

  await installCommand({ envFile: opts.envFile, provider: opts.provider, upgrade: scoped ?? true });

  const after = await loadLockfile(projectPath, location);
  for (const line of formatUpgradeSummary(summarizeUpgrade(before, after, scoped), basename(capabilitiesFile.path))) {
    info(line);
  }
}
