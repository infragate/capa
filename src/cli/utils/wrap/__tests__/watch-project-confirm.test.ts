import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { writeConfirmedFingerprint } from '../../../../shared/executable-surface';
import { generateProjectId } from '../../../../shared/paths';
import { buildSymlinkWorkspace } from '../symlink-workspace';
import { startWrapWatchers } from '../watch-project';

describe('wrap live re-apply after a confirmation', () => {
  let home: string;
  let realDir: string;
  let wsDir: string;
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'capa-watch-confirm-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    realDir = join(home, 'real');
    wsDir = join(home, 'ws');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'capabilities.yaml'), 'skills: []\nproviders: [cursor]\n');
    buildSymlinkWorkspace(realDir, wsDir, ['cursor']);
  });

  afterEach(() => {
    // Assigning undefined would store the string "undefined".
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {}
  });

  it('re-applies the shadow when commands get confirmed, with no file change', async () => {
    // An edit made in the wrap that adds a hook can't prompt from the watcher;
    // once the Web UI (or capa install) confirms it, the shadow has to catch up.
    const calls: unknown[] = [];
    const watchers = startWrapWatchers({
      realProjectPath: realDir,
      workspacePath: wsDir,
      providerId: 'cursor',
      capabilitiesPath: join(realDir, 'capabilities.yaml'),
      exclusionProviderIds: ['cursor'],
      install: async (opts) => {
        calls.push(opts);
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(calls).toHaveLength(0);

      writeConfirmedFingerprint(generateProjectId(resolve(realDir)), 'fp-confirmed-in-ui');
      // Poll notices within 200 ms, then the 2 s re-apply debounce.
      for (let i = 0; i < 40 && calls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ projectPath: resolve(wsDir), identityPath: resolve(realDir) });
    } finally {
      watchers.stop();
    }
  });
});
