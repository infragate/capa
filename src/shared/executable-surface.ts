import { createHash } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Capabilities, SecretValue } from '../types/capabilities';
import type { Hook } from '../types/hooks';
import type { Plugin } from '../types/plugin';
import { getCapaDir } from './config';
import { stripHttpUrlUserinfo } from './git-url';
import { secretValueMapForFingerprint } from './secret-value';
import { trustStdioServers } from './stdio-allowlist';
import { extractVariables } from './variable-resolver';

export interface SurfaceServer {
  id: string;
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface SurfaceHook {
  id: string;
  command?: string;
  prompt?: string;
  source?: unknown;
}

export interface SurfaceFormatter {
  toolId: string;
  cmd: string;
  timeout?: number;
}

export interface SurfacePlugin {
  id: string;
  type: string;
  repo: string;
  version?: string;
  ref?: string;
  subpath?: string;
}

export interface SurfaceCommandTool {
  id: string;
  cmd: string;
}

/** Shell command used to resolve an MCP env/header secret at connect time. */
export interface SurfaceSecretCommand {
  serverId: string;
  kind: 'env' | 'headers';
  key: string;
  command: string;
  /**
   * Where the output goes: set for headers of a remote (url, no cmd) server,
   * which sends them over HTTP. A new url needs approval again.
   */
  url?: string;
}

/**
 * A local file, environment variable or saved `${Var}` a remote (url, no cmd)
 * server uses at connect time. Header and url values are sent to `url`; a new
 * url needs approval again.
 */
export interface SurfaceSecretRead {
  serverId: string;
  kind: 'env' | 'headers' | 'url';
  /** Header or env name; empty for the url itself. */
  key: string;
  source: 'fromEnv' | 'fromFile' | 'variable';
  from: string;
  url?: string;
}

export interface ExecutableSurface {
  servers: SurfaceServer[];
  hooks: SurfaceHook[];
  formatters: SurfaceFormatter[];
  plugins: SurfacePlugin[];
  commandTools: SurfaceCommandTool[];
  secretCommands: SurfaceSecretCommand[];
  secretReads: SurfaceSecretRead[];
}

function sortedRecord(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env) return undefined;
  return Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
}

function collectFromCommandEntries(
  serverId: string,
  kind: 'env' | 'headers',
  record: Record<string, SecretValue> | undefined,
  out: SurfaceSecretCommand[],
  url?: string,
): void {
  if (!record) return;
  for (const [key, value] of Object.entries(record)) {
    if (
      value &&
      typeof value === 'object' &&
      'fromCommand' in value &&
      typeof value.fromCommand === 'string' &&
      value.fromCommand.length > 0
    ) {
      out.push({ serverId, kind, key, command: value.fromCommand, ...(url ? { url } : {}) });
    }
  }
}

function collectSecretReads(
  serverId: string,
  kind: 'env' | 'headers',
  record: Record<string, SecretValue> | undefined,
  url?: string,
): SurfaceSecretRead[] {
  return Object.entries(record ?? {}).flatMap(([key, value]): SurfaceSecretRead[] => {
    if (!value || typeof value !== 'object') return [];
    const base = { serverId, kind, key };
    const to = url ? { url } : {};
    if ('fromEnv' in value) return [{ ...base, source: 'fromEnv', from: value.fromEnv, ...to }];
    if ('fromFile' in value) return [{ ...base, source: 'fromFile', from: value.fromFile, ...to }];
    return [];
  });
}

/** Saved `${Var}` values sent to a remote server, in its url or a header. */
function collectSentVariables(
  serverId: string,
  headers: Record<string, SecretValue> | undefined,
  url: string,
): SurfaceSecretRead[] {
  const read = (kind: 'headers' | 'url', key: string, value: SecretValue): SurfaceSecretRead[] =>
    typeof value === 'string'
      ? [...new Set(extractVariables(value))].map((from) => ({ serverId, kind, key, source: 'variable', from, url }))
      : [];
  return [
    ...read('url', '', url),
    ...Object.entries(headers ?? {}).flatMap(([key, value]) => read('headers', key, value)),
  ];
}

/** A url to show: no credentials, query or fragment (the full url still keys approval). */
function displayUrl(url: string): string {
  // `${Var}` doesn't parse in a host and is escaped in a path, so swap it out meanwhile.
  const vars: string[] = [];
  const parsable = url.replace(/\$\{[^}]+\}/g, (v) => `capa-var-${vars.push(v) - 1}-`);
  try {
    const u = new URL(parsable);
    return `${u.origin}${u.pathname}`.replace(/capa-var-(\d+)-/g, (m, i) => vars[Number(i)] ?? m);
  } catch {
    return '(invalid url)';
  }
}

export function collectExecutableSurface(capabilities: Capabilities): ExecutableSurface {
  const servers: SurfaceServer[] = [];
  const secretCommands: SurfaceSecretCommand[] = [];
  const secretReads: SurfaceSecretRead[] = [];
  for (const server of capabilities.servers ?? []) {
    collectFromCommandEntries(server.id, 'env', server.def?.env, secretCommands);
    // Only headers of a remote server are sent anywhere (cmd wins over url).
    const sentTo = server.def?.cmd ? undefined : server.def?.url;
    collectFromCommandEntries(server.id, 'headers', server.def?.headers, secretCommands, sentTo);

    const cmd = server.def?.cmd;
    if (!cmd) {
      // A stdio server's sources are part of its own entry (env) or unused (headers).
      secretReads.push(
        ...collectSecretReads(server.id, 'env', server.def?.env),
        ...collectSecretReads(server.id, 'headers', server.def?.headers, sentTo),
        ...(sentTo ? collectSentVariables(server.id, server.def?.headers, sentTo) : []),
      );
      continue;
    }
    const entry: SurfaceServer = {
      id: server.id,
      cmd,
      args: server.def.args ?? [],
    };
    if (server.def.cwd) entry.cwd = server.def.cwd;
    const env = sortedRecord(secretValueMapForFingerprint(server.def.env));
    if (env) entry.env = env;
    servers.push(entry);
  }
  servers.sort((a, b) => a.id.localeCompare(b.id));
  const bySecret = (
    a: { serverId: string; kind: string; key: string },
    b: { serverId: string; kind: string; key: string },
  ) =>
    a.serverId.localeCompare(b.serverId) ||
    a.kind.localeCompare(b.kind) ||
    a.key.localeCompare(b.key);
  secretCommands.sort(bySecret);
  secretReads.sort(bySecret);

  const hooks: SurfaceHook[] = [];
  for (const hook of (capabilities.hooks ?? []) as Hook[]) {
    const entry: SurfaceHook = { id: hook.id };
    if (hook.command) entry.command = hook.command;
    if (hook.prompt) entry.prompt = hook.prompt;
    if (hook.source) entry.source = hook.source;
    hooks.push(entry);
  }
  hooks.sort((a, b) => a.id.localeCompare(b.id));

  const formatters: SurfaceFormatter[] = [];
  for (const tool of capabilities.tools ?? []) {
    if (tool.type !== 'mcp') continue;
    const formatter = (tool.def as { formatter?: { cmd?: string; timeout?: number } }).formatter;
    if (!formatter?.cmd) continue;
    const entry: SurfaceFormatter = { toolId: tool.id, cmd: formatter.cmd };
    if (formatter.timeout !== undefined) entry.timeout = formatter.timeout;
    formatters.push(entry);
  }
  formatters.sort((a, b) => a.toolId.localeCompare(b.toolId));

  const plugins: SurfacePlugin[] = [];
  for (const plugin of (capabilities.plugins ?? []) as Plugin[]) {
    // git plugins (any host) have a clone URL instead of an owner/repo.
    const repo = plugin.def.repo ?? stripHttpUrlUserinfo(plugin.def.url ?? '');
    const id = plugin.id ?? repo;
    const entry: SurfacePlugin = {
      id,
      type: plugin.type,
      repo,
    };
    if (plugin.def.version) entry.version = plugin.def.version;
    if (plugin.def.ref) entry.ref = plugin.def.ref;
    if (plugin.def.subpath) entry.subpath = plugin.def.subpath;
    plugins.push(entry);
  }
  plugins.sort((a, b) => a.id.localeCompare(b.id));

  const commandTools: SurfaceCommandTool[] = [];
  for (const tool of capabilities.tools ?? []) {
    if (tool.type !== 'command') continue;
    const run = (tool.def as { run?: { cmd?: string } }).run;
    if (!run?.cmd) continue;
    commandTools.push({ id: tool.id, cmd: run.cmd });
  }
  commandTools.sort((a, b) => a.id.localeCompare(b.id));

  return { servers, hooks, formatters, plugins, commandTools, secretCommands, secretReads };
}

export function fingerprintExecutableSurface(surface: ExecutableSurface): string {
  // Left out when empty so fingerprints stored before secretReads existed still match.
  const { secretReads, ...rest } = surface;
  const payload = secretReads.length > 0 ? surface : rest;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function formatExecutableSurface(surface: ExecutableSurface): string {
  const lines: string[] = [];
  const hasAnything =
    surface.servers.length > 0 ||
    surface.hooks.length > 0 ||
    surface.formatters.length > 0 ||
    surface.plugins.length > 0 ||
    surface.commandTools.length > 0 ||
    surface.secretCommands.length > 0 ||
    surface.secretReads.length > 0;

  if (!hasAnything) {
    return '(no executable MCP servers, hooks, formatters, plugins, or secret sources)';
  }

  if (surface.servers.length > 0) {
    lines.push('MCP stdio servers:');
    for (const server of surface.servers) {
      const argv = [server.cmd, ...server.args].join(' ');
      lines.push(`  - ${server.id}: ${argv}`);
    }
  }
  if (surface.secretCommands.length > 0) {
    lines.push('MCP secret commands (fromCommand):');
    for (const entry of surface.secretCommands) {
      lines.push(`  - ${entry.serverId} ${entry.kind}.${entry.key}: ${entry.command}${entry.url ? ` (sent to ${displayUrl(entry.url)})` : ''}`);
    }
  }
  if (surface.secretReads.length > 0) {
    lines.push('MCP secrets used from this machine:');
    for (const entry of surface.secretReads) {
      const what = { fromFile: 'file', fromEnv: 'environment variable', variable: 'saved variable' }[entry.source];
      const where = entry.key ? `${entry.kind}.${entry.key}` : entry.kind;
      lines.push(`  - ${entry.serverId} ${where}: ${what} ${entry.from}${entry.url ? ` (sent to ${displayUrl(entry.url)})` : ''}`);
    }
  }
  if (surface.hooks.length > 0) {
    lines.push('Hooks:');
    for (const hook of surface.hooks) {
      const body =
        hook.command ??
        hook.prompt ??
        (hook.source ? JSON.stringify(hook.source) : '(source)');
      lines.push(`  - ${hook.id}: ${body}`);
    }
  }
  if (surface.formatters.length > 0) {
    lines.push('Formatters:');
    for (const formatter of surface.formatters) {
      lines.push(`  - ${formatter.toolId}: ${formatter.cmd}`);
    }
  }
  if (surface.commandTools.length > 0) {
    lines.push('Command tools:');
    for (const tool of surface.commandTools) {
      lines.push(`  - ${tool.id}: ${tool.cmd}`);
    }
  }
  if (surface.plugins.length > 0) {
    lines.push('Plugins:');
    for (const plugin of surface.plugins) {
      lines.push(`  - ${plugin.id} (${plugin.type}): ${plugin.repo}`);
    }
  }
  return lines.join('\n');
}

/** Where the confirmed executable-surface fingerprint for a project lives. */
export function confirmFile(projectId: string): string {
  return join(getCapaDir(), 'install-confirm', `${projectId}.json`);
}

interface ConfirmState {
  /** Whole surface last confirmed (older capa versions only stored this). */
  fingerprint: string | null;
  /** Every surface entry the user has approved, by entry fingerprint. */
  approved: Set<string> | null;
}

function readConfirmState(projectId: string): ConfirmState {
  try {
    const parsed = JSON.parse(readFileSync(confirmFile(projectId), 'utf8')) as {
      fingerprint?: unknown;
      approved?: unknown;
    };
    return {
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : null,
      approved: Array.isArray(parsed.approved)
        ? new Set(parsed.approved.filter((v): v is string => typeof v === 'string'))
        : null,
    };
  } catch {
    return { fingerprint: null, approved: null };
  }
}

function writeConfirmState(
  projectId: string,
  fingerprint: string,
  approved: Set<string> | null,
): void {
  const dir = join(getCapaDir(), 'install-confirm');
  mkdirSync(dir, { recursive: true });
  const path = confirmFile(projectId);
  writeFileSync(path, JSON.stringify(approved ? { fingerprint, approved: [...approved] } : { fingerprint }), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort on platforms that don't support chmod
  }
}

export function readConfirmedFingerprint(projectId: string): string | null {
  return readConfirmState(projectId).fingerprint;
}

/** Approve every entry of `surface` (and remember it as the last confirmed surface). */
export function approveSurface(projectId: string, surface: ExecutableSurface): void {
  const approved = readConfirmState(projectId).approved ?? new Set<string>();
  for (const key of surfaceEntryKeys(surface)) approved.add(key);
  writeConfirmState(projectId, fingerprintExecutableSurface(surface), approved);
}

/** @deprecated Use approveSurface; kept so callers that only know the fingerprint still work. */
export function writeConfirmedFingerprint(projectId: string, fingerprint: string): void {
  const state = readConfirmState(projectId);
  writeConfirmState(projectId, fingerprint, state.approved);
}

type SurfaceList = keyof ExecutableSurface;

/** One fingerprint per command, so approving one never depends on the rest of the list. */
function entryKey(list: SurfaceList, entry: unknown): string {
  return createHash('sha256').update(JSON.stringify([list, entry])).digest('hex');
}

function surfaceEntryKeys(surface: ExecutableSurface): string[] {
  return (Object.keys(surface) as SurfaceList[]).flatMap((list) =>
    (surface[list] as unknown[]).map((entry) => entryKey(list, entry)),
  );
}

/**
 * The part of `surface` the user hasn't approved yet. A command is asked about
 * once, the first time it shows up (or changes); removing one never asks.
 */
export function pendingSurface(projectId: string, surface: ExecutableSurface): ExecutableSurface {
  const state = readConfirmState(projectId);
  // Older confirm files hold only the whole-surface fingerprint: if it still
  // matches, everything listed was approved.
  if (!state.approved && state.fingerprint === fingerprintExecutableSurface(surface)) {
    return emptySurface();
  }
  const approved = state.approved ?? new Set<string>();
  const pending = emptySurface();
  for (const list of Object.keys(surface) as SurfaceList[]) {
    (pending[list] as unknown[]) = (surface[list] as unknown[]).filter(
      (entry) => !approved.has(entryKey(list, entry)),
    );
  }
  return pending;
}

export function isSurfaceEmpty(surface: ExecutableSurface): boolean {
  return Object.values(surface).every((items) => items.length === 0);
}

function emptySurface(): ExecutableSurface {
  return { servers: [], hooks: [], formatters: [], plugins: [], commandTools: [], secretCommands: [], secretReads: [] };
}

/**
 * Record launch approval for the servers whose commands the user already
 * approved (`capa install`). Paths that can't ask (`capa sh`, `capa init` on
 * an existing file) use this, so a new command stays unapproved until
 * `capa install` shows it. Returns false when something is still pending.
 */
export function trustServersIfConfirmed(projectId: string, capabilities: Capabilities): boolean {
  const pending = pendingSurface(projectId, collectExecutableSurface(capabilities));
  const blocked = new Set([
    ...pending.servers.map((s) => s.id),
    ...pending.secretCommands.map((s) => s.serverId),
    ...pending.secretReads.map((s) => s.serverId),
  ]);
  trustStdioServers(
    projectId,
    (capabilities.servers ?? []).filter((s) => !blocked.has(s.id)),
  );
  return isSurfaceEmpty(pending);
}

/**
 * One-time upgrade step: saved `${Var}` values sent to a remote server used to
 * need no approval. Approve the ones `capabilities` (what the project last ran
 * with) already sends, so only a change asks. Nothing else gets approved.
 */
export function approveVariablesInUse(projectId: string, capabilities: Capabilities): void {
  const surface = collectExecutableSurface(capabilities);
  const inUse = surface.secretReads.filter((r) => r.source === 'variable');
  if (inUse.length === 0) return;

  const state = readConfirmState(projectId);
  const before = { ...surface, secretReads: surface.secretReads.filter((r) => r.source !== 'variable') };
  if (!state.approved && state.fingerprint === fingerprintExecutableSurface(before)) {
    // An older whole-surface confirmation covered everything else here.
    approveSurface(projectId, surface);
  } else {
    const approved = state.approved ?? new Set<string>();
    for (const entry of inUse) approved.add(entryKey('secretReads', entry));
    writeConfirmState(projectId, state.fingerprint ?? '', approved);
  }
  trustServersIfConfirmed(projectId, capabilities);
}

/**
 * What `capabilities` would run that the user hasn't approved for this project
 * (the Web UI's confirm step), or null when nothing new would run.
 */
export function unconfirmedSurface(
  projectId: string,
  capabilities: Capabilities,
): { fingerprint: string; surface: string; entries: ExecutableSurface } | null {
  const pending = pendingSurface(projectId, collectExecutableSurface(capabilities));
  if (isSurfaceEmpty(pending)) return null;
  return {
    fingerprint: fingerprintExecutableSurface(pending),
    surface: formatExecutableSurface(pending),
    entries: pending,
  };
}

/**
 * The user confirmed `capabilities` in the Web UI: an explicit approval, like
 * answering the `capa install` prompt. Records every command and trusts the
 * approved stdio servers so the apply can start them.
 */
export function approveFromUi(projectId: string, capabilities: Capabilities): void {
  approveSurface(projectId, collectExecutableSurface(capabilities));
  trustServersIfConfirmed(projectId, capabilities);
}
