import type { Hook } from '../../../types/hooks';

/**
 * Normalize command/prompt text so Claude-quoted and Cursor-relative rewrites
 * of the same plugin script compare equal (quotes + path separators).
 */
export function normalizeHookBodyForDedupe(value: string | undefined): string {
  if (value == null) return '';
  return value.replace(/"/g, '').replace(/\\/g, '/').trim();
}

/** Identity for coalescing sibling Claude/Cursor plugin hooks into one entry. */
export function pluginHookMergeKey(hook: {
  on: string;
  type?: string;
  command?: string;
  args?: string[];
  prompt?: string;
}): string {
  return [
    hook.on,
    hook.type ?? 'command',
    normalizeHookBodyForDedupe(hook.command),
    // `node a.js` and `node b.js` share a command but are different hooks.
    // JSON keeps argument boundaries: ["a b"] is not ["a", "b"].
    JSON.stringify((hook.args ?? []).map(normalizeHookBodyForDedupe)),
    normalizeHookBodyForDedupe(hook.prompt),
  ].join('\0');
}

/**
 * Sibling manifests often attach a provider-only matcher on one side
 * (e.g. Claude SessionStart `startup|clear|compact`) and omit it on the other.
 * Those are still the same hook. Distinct non-empty matchers stay separate.
 */
export function matchersCompatible(
  a: string | undefined,
  b: string | undefined,
): boolean {
  const ma = a?.trim() || '';
  const mb = b?.trim() || '';
  if (!ma || !mb) return true;
  return ma === mb;
}

/**
 * If an equivalent hook from the same plugin already exists, union providers:
 * the hook installs only on the harnesses whose variants declared it, never
 * on the rest (a harness without its own variant gets nothing, #381).
 * Provider-specific matchers are cleared when they disagree across siblings.
 * Returns true when the new entry was absorbed.
 */
export function coalescePluginHook(
  mergedHooks: Hook[],
  pluginInstallId: string,
  candidate: Hook,
  targetProvider: string,
): boolean {
  const key = pluginHookMergeKey(candidate);
  const existing = mergedHooks.find(
    (h) =>
      h.sourcePlugin?.id === pluginInstallId &&
      pluginHookMergeKey(h) === key &&
      matchersCompatible(h.matcher, candidate.matcher),
  );
  if (!existing) return false;

  // An unscoped hook of this plugin comes from the old fan-out behavior:
  // scope it to the harness declaring it now, then union as usual.
  if (!existing.providers || existing.providers.length === 0) {
    existing.providers = [targetProvider];
    if ((existing.matcher ?? '') !== (candidate.matcher ?? '')) {
      delete existing.matcher;
    }
    return true;
  }

  // Matcher from one provider (e.g. Claude SessionStart kinds) must not
  // become a Cursor `matcher` filter on the unified hook.
  if (
    !existing.providers.includes(targetProvider) &&
    (existing.matcher ?? '') !== (candidate.matcher ?? '')
  ) {
    delete existing.matcher;
  }
  existing.providers = [...new Set([...existing.providers, targetProvider])];
  return true;
}
