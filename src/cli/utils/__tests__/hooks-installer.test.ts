import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createHash } from 'crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CapaDatabase } from '../../../db/database';
import { installHooks, pruneOrphanHooks, cleanHooks } from '../hooks';
import { emptyLockfile, LockfileBuilder } from '../../../shared/lockfile';
import type { Hook } from '../../../types/hooks';
import type { AuthenticatedFetch } from '../../../shared/authenticated-fetch';
import type { GetSnapshotResult } from '../../../shared/cache';

const REMOTE_HOOK_BODY = 'echo from-remote\n';
const REMOTE_HOOK_SHA256 = createHash('sha256').update(REMOTE_HOOK_BODY, 'utf8').digest('hex');

function makeAuthFetch(body = REMOTE_HOOK_BODY): AuthenticatedFetch {
  return {
    fetch: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    hasAuth: () => false,
  } as unknown as AuthenticatedFetch;
}

const stubGetRepoSnapshot = async (): Promise<GetSnapshotResult> => {
  throw new Error('repo snapshot fetcher should not be invoked in inline-only tests');
};

describe('hooks-installer (claude inline-config)', () => {
  let tempDir: string;
  let projectPath: string;
  let db: CapaDatabase;
  let dbPath: string;
  const projectId = 'test-project';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-hooks-installer-'));
    projectPath = join(tempDir, 'project');
    require('fs').mkdirSync(projectPath, { recursive: true });
    dbPath = join(tempDir, 'capa.db');
    db = new CapaDatabase(dbPath);
    db.upsertProject({ id: projectId, path: projectPath });
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes a claude entry into .claude/settings.local.json and records it in managed_hooks', async () => {
    const hooks: Hook[] = [
      {
        id: 'audit-bash',
        on: 'beforeShell',
        type: 'command',
        command: 'echo running',
      },
    ];

    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks,
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(1);
    expect(result.warnings).toEqual([]);

    const settingsPath = join(projectPath, '.claude', 'settings.local.json');
    expect(existsSync(settingsPath)).toBe(true);
    expect(existsSync(join(projectPath, '.claude', 'settings.json'))).toBe(false);
    const config = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, any>;
    const events = config.hooks.PreToolUse;
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBe(1);
    expect(events[0].matcher).toBe('Bash');
    expect(events[0].hooks[0].command).toBe('echo running');
    expect(events[0].hooks[0].name).toBe('capa:audit-bash');

    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].providerId).toBe('claude-code');
    expect(rows[0].hookId).toBe('audit-bash');
    expect(JSON.parse(rows[0].locator)).toEqual(['PreToolUse', 0, 'hooks', 0]);
  });

  it('passthrough installs also write to .claude/settings.local.json', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'pt', on: 'sessionStart', command: 'echo pt' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
      trackManaged: false,
      nameTagPrefix: '',
    });
    expect(existsSync(join(projectPath, '.claude', 'settings.json'))).toBe(false);
    const local = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    expect(local.hooks.SessionStart[0].hooks[0].command).toBe('echo pt');
    expect(db.getManagedHooks(projectId)).toEqual([]);
  });

  it('passthrough drops its old copy from .claude/settings.json so the hook runs once', async () => {
    const sharedPath = join(projectPath, '.claude', 'settings.json');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    writeFileSync(sharedPath, JSON.stringify({
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        SessionStart: [{
          matcher: '',
          hooks: [
            { type: 'command', command: 'echo pt', name: 'pt' },
            { type: 'command', command: 'echo mine', name: 'pt' },
          ],
        }],
      },
    }));
    const run = () => installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'pt', on: 'sessionStart', command: 'echo pt' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
      trackManaged: false,
      nameTagPrefix: '',
    });
    await run();
    await run();

    const shared = JSON.parse(readFileSync(sharedPath, 'utf-8')) as any;
    const local = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    const all = [shared, local].flatMap((c) =>
      (c.hooks?.SessionStart ?? []).flatMap((g: any) => g.hooks),
    );
    expect(all.filter((h: any) => h.command === 'echo pt')).toHaveLength(1);
    expect(local.hooks.SessionStart[0].hooks[0].command).toBe('echo pt');
    // A same-named entry with a different command is the user's: it stays.
    expect(shared.hooks.SessionStart[0].hooks).toEqual([
      { type: 'command', command: 'echo mine', name: 'pt' },
    ]);
    expect(shared.permissions).toEqual({ allow: ['Bash(ls)'] });
  });

  it('preserves user-authored entries when capa upserts its own', async () => {
    const settingsPath = join(projectPath, '.claude', 'settings.local.json');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-script' }] },
            ],
          },
          permissions: ['*'],
        },
        null,
        2,
      ),
    );

    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'capa-bash', on: 'beforeShell', command: 'echo capa' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    const config = JSON.parse(readFileSync(settingsPath, 'utf-8')) as any;
    expect(config.permissions).toEqual(['*']);
    const bashEvents = config.hooks.PreToolUse[0].hooks;
    expect(bashEvents).toHaveLength(2);
    const commands = bashEvents.map((h: any) => h.command);
    expect(commands).toContain('user-script');
    expect(commands).toContain('echo capa');
  });

  it('warns and skips when a provider has no hook integration', async () => {
    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'whatever', on: 'sessionStart', command: 'echo' }],
      providers: ['amp'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(0);
    expect(result.warnings.some((w) => w.includes('does not support project-level hooks'))).toBe(true);
  });

  it('warns when canonical event has no mapping for provider', async () => {
    // Codex's hook surface has no `beforeFileRead` equivalent (it routes
    // file ops through PostToolUse + apply_patch instead), so it's a
    // stable choice for "canonical event with no mapping for provider".
    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'br', on: 'beforeFileRead', command: 'echo read' }],
      providers: ['codex'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(0);
    expect(result.warnings.some((w) => /no mapping/.test(w))).toBe(true);
  });

  it('source.type=local inside the project is referenced by a portable relative path', async () => {
    // Place a script inside the project and point the hook at it. Because the
    // script lives in the repo, capa must embed a PROJECT-RELATIVE path in the
    // provider config (not the author's absolute, machine-specific path) so the
    // committed config works for everyone who clones the repo.
    require('fs').mkdirSync(join(projectPath, 'scripts'), { recursive: true });
    const scriptPath = join(projectPath, 'scripts', 'lint.sh');
    writeFileSync(scriptPath, '#!/bin/sh\necho lint\n', 'utf-8');

    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'lint-after-edit',
          on: 'afterFileEdit',
          source: { type: 'local', path: 'scripts/lint.sh' },
        },
      ],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(1);

    const settings = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    const entry = settings.hooks.PostToolUse[0].hooks[0];
    // Relative, forward-slashed, ./-prefixed — and crucially NOT absolute.
    expect(entry.command).toBe('./scripts/lint.sh');
    expect(entry.command).not.toContain(projectPath);

    // No copy in ~/.capa — managed_hooks.scriptPath stays null so clean
    // never tries to unlink the user's file.
    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].scriptPath).toBeNull();
  });

  it('source.type=local outside the project keeps the absolute path', async () => {
    // A script that lives outside the project can't be committed, so a relative
    // path would be meaningless — capa keeps the absolute path in that case.
    const outsideDir = join(tempDir, 'outside');
    require('fs').mkdirSync(outsideDir, { recursive: true });
    const scriptPath = join(outsideDir, 'global-hook.sh');
    writeFileSync(scriptPath, '#!/bin/sh\necho hi\n', 'utf-8');

    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'global-edit',
          on: 'afterFileEdit',
          source: { type: 'local', path: '../outside/global-hook.sh' },
        },
      ],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(1);

    const settings = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    const entry = settings.hooks.PostToolUse[0].hooks[0];
    expect(entry.command).toBe(scriptPath);
  });

  it('prompt-type local source reads the file contents as the prompt text', async () => {
    // For a command hook, `source.type=local` references the script in
    // place. For a PROMPT hook there's no script to execute — the file *is*
    // the prompt text, so capa must read it inline (like inline/remote
    // sources) instead of leaving the run reference empty and skipping it.
    require('fs').mkdirSync(join(projectPath, 'prompts'), { recursive: true });
    const promptPath = join(projectPath, 'prompts', 'guard.txt');
    writeFileSync(promptPath, 'Only allow read-only commands.\n', 'utf-8');

    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'shell-guard',
          on: 'beforeShell',
          type: 'prompt',
          source: { type: 'local', path: 'prompts/guard.txt' },
        },
      ],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(1);
    expect(result.warnings).toEqual([]);

    const settings = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    const entry = settings.hooks.PreToolUse[0].hooks[0];
    expect(entry.type).toBe('prompt');
    expect(entry.prompt).toBe('Only allow read-only commands.\n');

    // The prompt is inlined into the provider config; nothing is
    // materialised under ~/.capa, so scriptPath stays null.
    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].scriptPath).toBeNull();
  });

  it('records remote sources in the lockfile builder', async () => {
    const lockBuilder = new LockfileBuilder(null);
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'remote-hook',
          on: 'beforeShell',
          source: { type: 'remote', url: 'https://8.8.8.8/hook.sh' },
        },
      ],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
      lockBuilder,
    });

    const lock = lockBuilder.build();
    expect(lock.hooks).toHaveLength(1);
    expect(lock.hooks[0].id).toBe('remote-hook');
    expect(lock.hooks[0].source).toBe('remote');
    expect(lock.hooks[0].url).toBe('https://8.8.8.8/hook.sh');
    expect(lock.hooks[0].bodySha256).toBe(REMOTE_HOOK_SHA256);
  });

  it('rejects HTTP remote hook URLs at install time', async () => {
    await expect(
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [
          {
            id: 'http-hook',
            on: 'beforeShell',
            source: { type: 'remote', url: 'http://example.com/hook.sh' },
          },
        ],
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      }),
    ).rejects.toThrow(/https/i);
  });

  it('rejects private and metadata HTTPS hook URLs at install time', async () => {
    await expect(
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [
          {
            id: 'ssrf-hook',
            on: 'beforeShell',
            source: { type: 'remote', url: 'https://10.0.0.9/hook.sh' },
          },
        ],
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      }),
    ).rejects.toThrow(/not allowed/i);

    await expect(
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [
          {
            id: 'metadata-hook',
            on: 'beforeShell',
            source: { type: 'remote', url: 'https://169.254.169.254/latest/meta-data/' },
          },
        ],
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      }),
    ).rejects.toThrow(/not allowed/i);
  });

  it('fails install when a pinned bodySha256 does not match the fetched body', async () => {
    const previous = emptyLockfile();
    previous.hooks.push({
      id: 'remote-hook',
      source: 'remote',
      repo: null,
      url: 'https://8.8.8.8/hook.sh',
      requestedVersion: null,
      requestedRef: null,
      resolvedRef: null,
      resolvedVersion: null,
      bodySha256: createHash('sha256').update('original-body\n', 'utf8').digest('hex'),
    });
    const lockBuilder = new LockfileBuilder(previous);

    await expect(
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [
          {
            id: 'remote-hook',
            on: 'beforeShell',
            source: { type: 'remote', url: 'https://8.8.8.8/hook.sh' },
          },
        ],
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch('echo mutated\n'),
        getRepoSnapshot: stubGetRepoSnapshot,
        lockBuilder,
      }),
    ).rejects.toThrow(/content changed upstream/i);
  });
});

describe('hooks-installer (cursor standalone)', () => {
  let tempDir: string;
  let projectPath: string;
  let db: CapaDatabase;
  const projectId = 'test-project';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-hooks-installer-cur-'));
    projectPath = join(tempDir, 'project');
    require('fs').mkdirSync(projectPath, { recursive: true });
    db = new CapaDatabase(join(tempDir, 'capa.db'));
    db.upsertProject({ id: projectId, path: projectPath });
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes a cursor envelope and replaces capa-tagged entries on re-install', async () => {
    const installOnce = (command: string) =>
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [{ id: 'shell-audit', on: 'beforeShell', command }],
        providers: ['cursor'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      });

    await installOnce('echo first');
    await installOnce('echo second');

    const path = join(projectPath, '.cursor', 'hooks.json');
    expect(existsSync(path)).toBe(true);
    const config = JSON.parse(readFileSync(path, 'utf-8')) as any;
    expect(config.version).toBe(1);
    expect(config.hooks.beforeShellExecution).toHaveLength(1);
    expect(config.hooks.beforeShellExecution[0].command).toBe('echo second');

    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
  });

  it('serializes matcher as matcher, never pattern, on postToolUse', async () => {
    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'cursor-matcher-repro',
          on: 'afterTool',
          matcher: 'Write|Edit',
          command: 'echo check-docs',
          timeout: 10,
          failClosed: false,
        },
      ],
      providers: ['cursor'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(1);
    expect(result.warnings).toEqual([]);

    const config = JSON.parse(
      readFileSync(join(projectPath, '.cursor', 'hooks.json'), 'utf-8'),
    ) as { hooks: { postToolUse: Array<Record<string, unknown>> } };
    expect(config.hooks.postToolUse).toHaveLength(1);
    const entry = config.hooks.postToolUse[0];
    expect(entry.matcher).toBe('Write|Edit');
    expect(entry.pattern).toBeUndefined();
    expect(entry.command).toBe('echo check-docs');
    expect(entry.timeout).toBe(10);
    expect(entry.name).toBe('capa:cursor-matcher-repro');
    expect(Object.keys(entry)).not.toContain('pattern');
  });

  it('cleanHooks removes only capa-owned cursor entries', async () => {
    const hooksPath = join(projectPath, '.cursor', 'hooks.json');
    require('fs').mkdirSync(join(projectPath, '.cursor'), { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            postToolUse: [
              { command: './user-hook.sh', matcher: 'Read', name: 'user-authored' },
            ],
          },
        },
        null,
        2,
      ),
    );

    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'cursor-matcher-repro',
          on: 'afterTool',
          matcher: 'Write|Edit',
          command: 'echo capa',
        },
      ],
      providers: ['cursor'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    const beforeClean = JSON.parse(readFileSync(hooksPath, 'utf-8')) as {
      hooks: { postToolUse: Array<{ name?: string }> };
    };
    expect(beforeClean.hooks.postToolUse).toHaveLength(2);

    const { removed } = cleanHooks(projectPath, projectId, db);
    expect(removed).toBe(1);
    expect(db.getManagedHooks(projectId)).toEqual([]);

    const after = JSON.parse(readFileSync(hooksPath, 'utf-8')) as {
      hooks: { postToolUse: Array<{ name?: string; command?: string; matcher?: string; pattern?: string }> };
    };
    expect(after.hooks.postToolUse).toHaveLength(1);
    expect(after.hooks.postToolUse[0].name).toBe('user-authored');
    expect(after.hooks.postToolUse[0].command).toBe('./user-hook.sh');
    expect(after.hooks.postToolUse[0].matcher).toBe('Read');
    expect(after.hooks.postToolUse[0].pattern).toBeUndefined();
  });
});

describe('hooks-installer — pruneOrphanHooks / cleanHooks', () => {
  let tempDir: string;
  let projectPath: string;
  let db: CapaDatabase;
  const projectId = 'test-project';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-hooks-prune-'));
    projectPath = join(tempDir, 'project');
    require('fs').mkdirSync(projectPath, { recursive: true });
    db = new CapaDatabase(join(tempDir, 'capa.db'));
    db.upsertProject({ id: projectId, path: projectPath });
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('drops entries no longer requested but keeps current ones', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        { id: 'a', on: 'beforeShell', command: 'echo a' },
        { id: 'b', on: 'beforeShell', command: 'echo b' },
      ],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(db.getManagedHooks(projectId)).toHaveLength(2);

    const result = pruneOrphanHooks(
      projectPath,
      projectId,
      [{ id: 'a', on: 'beforeShell', command: 'echo a' }],
      ['claude-code'],
      db,
    );
    expect(result.removed).toBe(1);
    const remaining = db.getManagedHooks(projectId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].hookId).toBe('a');

    const settings = JSON.parse(
      readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'),
    ) as any;
    const bashHooks = settings.hooks.PreToolUse[0].hooks;
    expect(bashHooks).toHaveLength(1);
    expect(bashHooks[0].command).toBe('echo a');
  });

  it('drops the old entry when a changed hook can no longer be installed for a provider', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'gate', on: 'stop', command: 'echo old' }],
      providers: ['antigravity', 'claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    const hooksJson = join(projectPath, '.agents', 'hooks.json');
    expect(JSON.parse(readFileSync(hooksJson, 'utf-8'))['capa:gate']).toBeDefined();

    // Antigravity only runs commands, so the prompt version can't replace it.
    const result = pruneOrphanHooks(
      projectPath,
      projectId,
      [{ id: 'gate', on: 'stop', type: 'prompt', prompt: 'ok?' } as Hook],
      ['antigravity', 'claude-code'],
      db,
    );
    expect(result.removed).toBe(1);
    expect(JSON.parse(readFileSync(hooksJson, 'utf-8'))['capa:gate']).toBeUndefined();
    expect(db.getManagedHooks(projectId).map((r) => r.providerId)).toEqual(['claude-code']);
  });

  it('warns when a user-disabled Antigravity hook is kept disabled on re-install', async () => {
    const install = () =>
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [{ id: 'guard', on: 'beforeShell', command: 'echo guard' }],
        providers: ['antigravity'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      });
    expect((await install()).warnings).toEqual([]);
    const hooksJson = join(projectPath, '.agents', 'hooks.json');
    const config = JSON.parse(readFileSync(hooksJson, 'utf-8'));
    config['capa:guard'].enabled = false;
    writeFileSync(hooksJson, JSON.stringify(config));

    const result = await install();
    expect(result.warnings).toEqual([
      'capa hook guard is disabled in .agents/hooks.json; capa left it disabled',
    ]);
    expect(JSON.parse(readFileSync(hooksJson, 'utf-8'))['capa:guard'].enabled).toBe(false);
  });

  it('refuses an antigravity:enabled event instead of replacing the toggle', async () => {
    const result = await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'bad', on: 'antigravity:enabled', command: 'echo x' }],
      providers: ['antigravity'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(result.installed).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('"enabled" is the Antigravity hook on/off toggle');
    expect(existsSync(join(projectPath, '.agents', 'hooks.json'))).toBe(false);
  });

  it('keeps the managed_hooks row when on-disk prune fails so future runs can retry', async () => {
    // Install a hook, then corrupt the locator so removeManagedHookEntry
    // throws. The DB row should survive the failed prune (warn-but-retry)
    // instead of leaving an orphan entry in the provider config forever.
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'orphan', on: 'beforeShell', command: 'echo orphan' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(db.getManagedHooks(projectId)).toHaveLength(1);

    // Corrupt the stored locator so JSON.parse-then-validate throws.
    db.upsertManagedHook({
      projectId,
      providerId: 'claude-code',
      hookId: 'orphan',
      configPath: join(projectPath, '.claude', 'settings.local.json'),
      locator: '"not-an-array"',
      scriptPath: null,
    });
    expect(db.getManagedHooks(projectId)[0].locator).toBe('"not-an-array"');

    const result = pruneOrphanHooks(projectPath, projectId, [], ['claude-code'], db);
    expect(result.removed).toBe(0);
    expect(result.warnings.some((w) => /prune failed/.test(w))).toBe(true);
    // DB row preserved so the next run can retry — no orphan in config.
    expect(db.getManagedHooks(projectId)).toHaveLength(1);
  });

  it('cleanHooks wipes every entry and config keys for the project', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'a', on: 'beforeShell', command: 'echo a' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    const { removed } = cleanHooks(projectPath, projectId, db);
    expect(removed).toBe(1);
    expect(db.getManagedHooks(projectId)).toEqual([]);
    // capa's per-clone file held only capa entries, so it is deleted.
    expect(existsSync(join(projectPath, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('cleanHooks keeps a local file that still has other content', async () => {
    const localPath = join(projectPath, '.claude', 'settings.local.json');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    writeFileSync(localPath, JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'a', on: 'beforeShell', command: 'echo a' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    cleanHooks(projectPath, projectId, db);
    expect(JSON.parse(readFileSync(localPath, 'utf-8'))).toEqual({
      permissions: { allow: ['Bash(ls)'] },
    });
  });

  it('moves capa entries out of .claude/settings.json into settings.local.json (#380)', async () => {
    // Pre-#380 state: capa wrote its entry into the shared settings.json
    // next to the team's permissions and a hand-written hook.
    const sharedPath = join(projectPath, '.claude', 'settings.json');
    const localPath = join(projectPath, '.claude', 'settings.local.json');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    writeFileSync(sharedPath, JSON.stringify({
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'user-script' },
              { name: 'capa:shared-remote', type: 'command', command: 'old-path' },
            ],
          },
        ],
      },
    }, null, 2));
    const scriptDir = join(tempDir, 'scripts');
    require('fs').mkdirSync(scriptDir, { recursive: true });
    const scriptPath = join(scriptDir, 'shared-remote');
    writeFileSync(scriptPath, 'echo hi\n');
    db.upsertManagedHook({
      projectId,
      providerId: 'claude-code',
      hookId: 'shared-remote',
      configPath: sharedPath,
      locator: JSON.stringify(['PreToolUse', 0, 'hooks', 1]),
      scriptPath,
    });

    const hooks: Hook[] = [{ id: 'shared-remote', on: 'beforeShell', command: 'echo capa' }];
    const runOnce = async () => {
      const prune = pruneOrphanHooks(projectPath, projectId, hooks, ['claude-code'], db);
      await installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks,
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      });
      return prune;
    };

    const first = await runOnce();
    expect(first.warnings).toEqual([]);
    // A move is not reported as a removal.
    expect(first.removed).toBe(0);

    const shared = JSON.parse(readFileSync(sharedPath, 'utf-8')) as any;
    expect(shared.permissions).toEqual({ allow: ['Bash(npm test)'] });
    expect(shared.hooks.PreToolUse[0].hooks).toEqual([{ type: 'command', command: 'user-script' }]);

    const local = JSON.parse(readFileSync(localPath, 'utf-8')) as any;
    expect(local.hooks.PreToolUse[0].hooks[0].name).toBe('capa:shared-remote');
    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].configPath).toBe(localPath);
    // The materialised script is reused, not deleted.
    expect(existsSync(scriptPath)).toBe(true);

    // Second run is a no-op on both files.
    const sharedBefore = readFileSync(sharedPath, 'utf-8');
    const localBefore = readFileSync(localPath, 'utf-8');
    const second = await runOnce();
    expect(second.removed).toBe(0);
    expect(readFileSync(sharedPath, 'utf-8')).toBe(sharedBefore);
    expect(readFileSync(localPath, 'utf-8')).toBe(localBefore);
  });

  describe('moving out of .claude/settings.json', () => {
    const SHARED_ENTRY = { name: 'capa:a', type: 'command', command: 'old' };
    const sharedPath = () => join(projectPath, '.claude', 'settings.json');
    const localPath = () => join(projectPath, '.claude', 'settings.local.json');
    const seedOldRow = (configPath: string) =>
      db.upsertManagedHook({
        projectId,
        providerId: 'claude-code',
        hookId: 'a',
        configPath,
        locator: JSON.stringify(['SessionStart', 0, 'hooks', 0]),
        scriptPath: null,
      });
    const seedShared = (raw?: string) => {
      require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
      writeFileSync(sharedPath(), raw ?? JSON.stringify({ hooks: { SessionStart: [{ hooks: [SHARED_ENTRY] }] } }));
      seedOldRow(sharedPath());
    };
    const install = (hooks: Hook[] = [{ id: 'a', on: 'sessionStart', command: 'new' }], fetchBody?: AuthenticatedFetch) =>
      installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks,
        providers: ['claude-code'],
        db,
        authFetch: fetchBody ?? makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      });

    it('never deletes the old shared file when a move empties it', async () => {
      seedShared();
      await install();
      expect(JSON.parse(readFileSync(sharedPath(), 'utf-8'))).toEqual({});
      expect(db.getManagedHooks(projectId)[0].configPath).toBe(localPath());
    });

    it('does not move a row whose file is outside the project (wrap shadow)', async () => {
      const shadowSettings = join(tempDir, 'shadow', '.claude', 'settings.json');
      require('fs').mkdirSync(join(tempDir, 'shadow', '.claude'), { recursive: true });
      const content = JSON.stringify({ hooks: { SessionStart: [{ hooks: [SHARED_ENTRY] }] } });
      writeFileSync(shadowSettings, content);
      seedOldRow(shadowSettings);

      const result = await install();
      expect(result.installed).toBe(1);
      expect(readFileSync(shadowSettings, 'utf-8')).toBe(content);
    });

    it('keeps the old entry and row when the new hook cannot be installed', async () => {
      seedShared();
      const failingFetch = {
        fetch: async () => new Response('nope', { status: 500 }),
        hasAuth: () => false,
      } as unknown as AuthenticatedFetch;
      const result = await install(
        [{ id: 'a', on: 'sessionStart', type: 'command', source: { type: 'remote', url: 'https://8.8.8.8/hook.sh' } }],
        failingFetch,
      );
      expect(result.installed).toBe(0);
      expect(JSON.parse(readFileSync(sharedPath(), 'utf-8')).hooks.SessionStart[0].hooks).toEqual([SHARED_ENTRY]);
      expect(db.getManagedHooks(projectId)[0].configPath).toBe(sharedPath());
      expect(existsSync(localPath())).toBe(false);
    });

    it('rolls back and retries later when the old file cannot be edited', async () => {
      seedShared('{ not json');
      const first = await install();
      expect(first.installed).toBe(0);
      expect(first.warnings.some((w) => /could not move it out of \.claude\/settings\.json/.test(w))).toBe(true);
      // The new copy is taken back out and the row still tracks the old file.
      expect(existsSync(localPath())).toBe(false);
      expect(db.getManagedHooks(projectId)[0].configPath).toBe(sharedPath());

      // Once the file is fixed, the next install finishes the move.
      writeFileSync(sharedPath(), JSON.stringify({ hooks: { SessionStart: [{ hooks: [SHARED_ENTRY] }] } }));
      const second = await install();
      expect(second.warnings).toEqual([]);
      expect(JSON.parse(readFileSync(sharedPath(), 'utf-8'))).toEqual({});
      expect(db.getManagedHooks(projectId)[0].configPath).toBe(localPath());
    });

    it('refuses to follow a symlinked old file out of the project', async () => {
      const outside = join(tempDir, 'outside.json');
      const content = JSON.stringify({ hooks: { SessionStart: [{ hooks: [SHARED_ENTRY] }] } });
      writeFileSync(outside, content);
      require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
      try {
        require('fs').symlinkSync(outside, sharedPath(), 'file');
      } catch {
        return; // no symlink privilege (Windows without developer mode)
      }
      seedOldRow(sharedPath());

      const result = await install();
      expect(result.warnings.some((w) => /outside this project/.test(w))).toBe(true);
      expect(readFileSync(outside, 'utf-8')).toBe(content);
      expect(db.getManagedHooks(projectId)[0].configPath).toBe(sharedPath());
    });
  });

  it('onlyDesiredProviders leaves other providers managed hooks untouched (wrap)', async () => {
    // Simulate: capa install for cursor, then wrap install for claude-code
    // sharing the same projectId — must not strip cursor hooks from the real project.
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'keep-me', on: 'sessionStart', command: 'echo cursor' }],
      providers: ['cursor'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    expect(db.getManagedHooks(projectId).some((r) => r.providerId === 'cursor')).toBe(true);

    const result = pruneOrphanHooks(
      join(tempDir, 'shadow-workspace'),
      projectId,
      [{ id: 'keep-me', on: 'sessionStart', command: 'echo cursor' }],
      ['claude-code'],
      db,
      { onlyDesiredProviders: true },
    );
    expect(result.removed).toBe(0);
    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0].providerId).toBe('cursor');
    expect(rows[0].hookId).toBe('keep-me');

    const hooksJson = JSON.parse(
      readFileSync(join(projectPath, '.cursor', 'hooks.json'), 'utf-8'),
    ) as { hooks?: Record<string, unknown[]> };
    expect(hooksJson.hooks?.sessionStart?.length).toBeGreaterThan(0);
  });

  it('without onlyDesiredProviders, other providers are still pruned (normal install)', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'drop-me', on: 'sessionStart', command: 'echo cursor' }],
      providers: ['cursor'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    const result = pruneOrphanHooks(
      projectPath,
      projectId,
      [{ id: 'drop-me', on: 'sessionStart', command: 'echo cursor' }],
      ['claude-code'],
      db,
    );
    expect(result.removed).toBe(1);
    expect(db.getManagedHooks(projectId)).toEqual([]);
  });

  it('mutateRoot refuses to touch hook configs outside the shadow workspace', async () => {
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [{ id: 'real-claude', on: 'beforeShell', command: 'echo real' }],
      providers: ['claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });
    const realSettings = join(projectPath, '.claude', 'settings.local.json');
    const before = readFileSync(realSettings, 'utf-8');

    const shadow = join(tempDir, 'shadow-workspace');
    const result = pruneOrphanHooks(
      shadow,
      projectId,
      [],
      ['claude-code'],
      db,
      { onlyDesiredProviders: true, mutateRoot: shadow },
    );
    expect(result.removed).toBe(0);
    expect(db.getManagedHooks(projectId)).toHaveLength(1);
    expect(readFileSync(realSettings, 'utf-8')).toBe(before);
  });

  it('preserves shared materialized scripts when only one provider row is pruned (wrap)', async () => {
    // Remote/source hooks materialize once under ~/.capa/hooks/<projectId>/<hookId>
    // and both provider rows reference that same scriptPath.
    await installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        {
          id: 'shared-remote',
          on: 'beforeShell',
          type: 'command',
          source: { type: 'remote', url: 'https://8.8.8.8/hook.sh' },
        },
      ],
      providers: ['cursor', 'claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

    const rows = db.getManagedHooks(projectId);
    expect(rows).toHaveLength(2);
    const scriptPath = rows[0].scriptPath;
    expect(scriptPath).toBeTruthy();
    expect(rows.every((r) => r.scriptPath === scriptPath)).toBe(true);
    expect(existsSync(scriptPath!)).toBe(true);

    // Scoped prune: drop claude's orphaned row, keep cursor's row.
    const result = pruneOrphanHooks(
      projectPath,
      projectId,
      [],
      ['claude-code'],
      db,
      { onlyDesiredProviders: true },
    );
    expect(result.removed).toBe(1);
    const remaining = db.getManagedHooks(projectId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].providerId).toBe('cursor');
    expect(remaining[0].scriptPath).toBe(scriptPath);
    expect(existsSync(scriptPath!)).toBe(true);
  });
});

describe('hooks-installer — shared-file warnings (#380)', () => {
  let tempDir: string;
  let projectPath: string;
  let db: CapaDatabase;
  const projectId = 'test-project';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-hooks-shared-'));
    projectPath = join(tempDir, 'project');
    require('fs').mkdirSync(projectPath, { recursive: true });
    db = new CapaDatabase(join(tempDir, 'capa.db'));
    db.upsertProject({ id: projectId, path: projectPath });
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const git = (...args: string[]) =>
    require('child_process').execFileSync('git', args, { cwd: projectPath, stdio: 'ignore' });

  const installCursor = () =>
    installHooks({
      projectPath,
      projectId,
      capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
      hooks: [
        { id: 'a', on: 'sessionStart', command: 'echo a' },
        { id: 'b', on: 'beforeShell', command: 'echo b' },
      ],
      providers: ['cursor', 'claude-code'],
      db,
      authFetch: makeAuthFetch(),
      getRepoSnapshot: stubGetRepoSnapshot,
    });

  it('warns once per provider when its shared hook file is tracked by git', async () => {
    git('init', '-q');
    require('fs').mkdirSync(join(projectPath, '.cursor'), { recursive: true });
    writeFileSync(join(projectPath, '.cursor', 'hooks.json'), '{}\n');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    writeFileSync(join(projectPath, '.claude', 'settings.local.json'), '{}\n');
    git('add', '.cursor/hooks.json', '.claude/settings.local.json');

    const { warnings } = await installCursor();
    const tracked = warnings.filter((w) => /tracked by git/.test(w));
    // Claude's file is per-clone (`local`), so only cursor warns.
    expect(tracked).toHaveLength(1);
    expect(tracked[0]).toContain('.cursor/hooks.json');
  });

  it('does not warn when the hook file is untracked or there is no repo', async () => {
    expect((await installCursor()).warnings).toEqual([]);
    git('init', '-q');
    expect((await installCursor()).warnings).toEqual([]);
  });

  it('notes user hooks left in settings.json after a move, once', async () => {
    const sharedPath = join(projectPath, '.claude', 'settings.json');
    require('fs').mkdirSync(join(projectPath, '.claude'), { recursive: true });
    const seed = (extraUserHooks: boolean) => {
      writeFileSync(sharedPath, JSON.stringify({
        hooks: {
          SessionStart: [{
            hooks: [
              { name: 'capa:a', type: 'command', command: 'x' },
              ...(extraUserHooks ? [{ type: 'command', command: 'u1' }, { type: 'command', command: 'u2' }] : []),
            ],
          }],
        },
      }));
      db.upsertManagedHook({
        projectId,
        providerId: 'claude-code',
        hookId: 'a',
        configPath: sharedPath,
        locator: JSON.stringify(['SessionStart', 0, 'hooks', 0]),
        scriptPath: null,
      });
    };
    const install = async () =>
      (await installHooks({
        projectPath,
        projectId,
        capabilitiesFilePath: join(projectPath, 'capabilities.yaml'),
        hooks: [{ id: 'a', on: 'sessionStart', command: 'x' }],
        providers: ['claude-code'],
        db,
        authFetch: makeAuthFetch(),
        getRepoSnapshot: stubGetRepoSnapshot,
      })).warnings;

    seed(true);
    const first = await install();
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(".claude/settings.json still has 2 hooks capa doesn't manage");
    // Already moved: the next install says nothing.
    expect(await install()).toEqual([]);

    // No user hooks left over: no notice.
    db.clearManagedHooks(projectId);
    seed(false);
    expect(await install()).toEqual([]);
  });
});
