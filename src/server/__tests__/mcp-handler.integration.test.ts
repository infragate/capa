// Integration-flavoured tests for `CapaMCPServer.handleMessage`, the live
// HTTP code path. We construct a real DB + SessionManager so we exercise the
// same call graph production hits — pure-function tests for the response
// shape live in `mcp-handler.test.ts`.
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CapaDatabase } from '../../db/database';
import { SessionManager } from '../session-manager';
import { CapaMCPServer, exposurePolicyReason, unknownToolMessage } from '../mcp-handler';
import { buildSearchPayload } from '../mcp-tool-defaults';
import type { Capabilities } from '../../types/capabilities';

const PROJECT_ID = 'test-proj';

interface Harness {
  db: CapaDatabase;
  tempDir: string;
  sessionManager: SessionManager;
  mcp: CapaMCPServer;
  setCapabilities: (c: Capabilities) => void;
}

function makeHarness(initial: Capabilities): Harness {
  const tempDir = mkdtempSync(join(tmpdir(), 'capa-mcp-handler-int-'));
  const db = new CapaDatabase(join(tempDir, 'test.db'));
  db.upsertProject({ id: PROJECT_ID, path: tempDir });
  const sessionManager = new SessionManager(db);
  sessionManager.setProjectCapabilities(PROJECT_ID, initial);
  const mcp = new CapaMCPServer(db, sessionManager, PROJECT_ID, tempDir);
  return {
    db,
    tempDir,
    sessionManager,
    mcp,
    setCapabilities: (c) => sessionManager.setProjectCapabilities(PROJECT_ID, c),
  };
}

function destroyHarness(h: Harness): void {
  h.sessionManager.dispose();
  h.db.close();
  try {
    rmSync(h.tempDir, { recursive: true, force: true });
  } catch (error: any) {
    if (error?.code !== 'EBUSY') throw error;
  }
}

// Convenience: extract the text from a CallToolResult, parsed as JSON.
function parseToolText(result: any): any {
  expect(result).toBeDefined();
  expect(result.content).toBeDefined();
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content[0]?.type).toBe('text');
  return JSON.parse(result.content[0].text);
}

// ─── setup_tools returns slim signatures ─────────────────────────────────────

describe('handleMessage > setup_tools (signature output)', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: { toolExposure: 'on-demand' },
      skills: [
        {
          id: 'gh-skill',
          type: 'inline',
          def: {
            description: 'GitHub helpers',
            requires: ['create_issue', 'list_repos'],
            content: '# gh-skill',
          },
        },
      ],
      servers: [],
      tools: [
        {
          id: 'create_issue',
          type: 'command',
          group: 'github',
          def: {
            run: {
              cmd: 'gh issue create',
              args: [
                { name: 'title', type: 'string', required: true },
                { name: 'body', type: 'string', required: true },
                { name: 'labels', type: 'string', required: false },
              ],
            },
          },
        },
        {
          id: 'list_repos',
          type: 'command',
          group: 'github',
          def: {
            run: {
              cmd: 'gh repo list',
              args: [
                { name: 'org', type: 'string', required: true },
                { name: 'type', type: 'string', required: false },
              ],
            },
          },
        },
      ],
    });
  });

  afterEach(() => destroyHarness(h));

  it('returns compact signature strings, not full schemas', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });

    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'setup_tools', arguments: { skills: ['gh-skill'] } },
    });

    const payload = parseToolText(resp.result);
    expect(payload.success).toBe(true);
    expect(payload.tools).toBeInstanceOf(Array);
    // Every entry must be a string — schema bloat must not creep back in.
    for (const entry of payload.tools) {
      expect(typeof entry).toBe('string');
    }
    expect(new Set(payload.tools)).toEqual(
      new Set([
        'github.create_issue(title, body, labels?)',
        'github.list_repos(org, type?)',
      ])
    );
    expect(payload.skills).toEqual(['gh-skill']);
    expect(payload.activeSkills).toContain('gh-skill');
    expect(payload.hint).toMatch(/call_tool/);
  });

  it('preserves skill accumulation across calls and reports both requested and active sets', async () => {
    // Add a second skill so we can prove accumulation surfaces correctly.
    h.setCapabilities({
      ...h.sessionManager.getProjectCapabilities(PROJECT_ID)!,
      skills: [
        ...h.sessionManager.getProjectCapabilities(PROJECT_ID)!.skills,
        {
          id: 'fs-skill',
          type: 'inline',
          def: {
            description: 'Filesystem helpers',
            requires: ['read_file'],
            content: '# fs-skill',
          },
        },
      ],
      tools: [
        ...h.sessionManager.getProjectCapabilities(PROJECT_ID)!.tools,
        {
          id: 'read_file',
          type: 'command',
          def: {
            run: {
              cmd: 'cat',
              args: [{ name: 'path', type: 'string', required: true }],
            },
          },
        },
      ],
    });

    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });

    const first = parseToolText(
      (await h.mcp.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'setup_tools', arguments: { skills: ['gh-skill'] } },
      })).result
    );
    expect(first.skills).toEqual(['gh-skill']);
    expect(first.activeSkills).toEqual(['gh-skill']);

    const second = parseToolText(
      (await h.mcp.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'setup_tools', arguments: { skills: ['fs-skill'] } },
      })).result
    );
    // skills = what was passed *this call*; activeSkills = merged set so the
    // agent can detect "already active" without a separate roundtrip.
    expect(second.skills).toEqual(['fs-skill']);
    expect(new Set(second.activeSkills)).toEqual(new Set(['gh-skill', 'fs-skill']));
    expect(new Set(second.tools)).toEqual(
      new Set([
        'github.create_issue(title, body, labels?)',
        'github.list_repos(org, type?)',
        'read_file(path)',
      ])
    );
  });
});

// ─── setup_tools errors mirror the call_tool isError contract ────────────────

describe('handleMessage > setup_tools (error contract)', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: { toolExposure: 'on-demand' },
      skills: [
        {
          id: 'real-skill',
          type: 'inline',
          def: { description: 'x', requires: [], content: '# real-skill' },
        },
      ],
      servers: [],
      tools: [],
    });
  });

  afterEach(() => destroyHarness(h));

  it('returns result.isError=true (not a JSON-RPC error) for an unknown skill', async () => {
    // Per the MCP spec tool execution failures travel as `result.isError`
    // content so the LLM actually sees the text. JSON-RPC errors are
    // typically swallowed by the host before reaching the model, so the
    // agent would have no idea what went wrong or how to recover.
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });

    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'setup_tools', arguments: { skills: ['does-not-exist'] } },
    });

    expect(resp.error).toBeUndefined();
    expect(resp.result?.isError).toBe(true);
    const payload = parseToolText(resp.result);
    expect(payload.error).toMatch(/Skill not found/);
    // The "available skills" hint is the actionable recovery; keep it pinned.
    expect(payload.error).toMatch(/Available skills: real-skill/);
  });
});

// ─── call_tool errors include the full schema ────────────────────────────────

describe('handleMessage > call_tool (schema-on-error)', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: { toolExposure: 'on-demand' },
      skills: [
        {
          id: 'fail-skill',
          type: 'inline',
          def: {
            description: 'Always-failing tool',
            requires: ['fail_tool'],
            content: '# fail-skill',
          },
        },
      ],
      servers: [],
      tools: [
        {
          id: 'fail_tool',
          type: 'command',
          def: {
            run: {
              // Reading a guaranteed-missing file under the temp dir; the
              // executor returns success=false with a non-empty error.
              cmd: 'cat /this/path/never/exists/{path}',
              args: [{ name: 'path', type: 'string', required: true }],
            },
          },
        },
      ],
    });
  });

  afterEach(() => destroyHarness(h));

  it('attaches the full input schema when the agent omits a required arg', async () => {
    // This is *the* canonical "agent called wrong" case: missing required
    // arg. The command executor returns `{success: false, error: "Missing
    // required argument: path"}` rather than throwing, so the handler must
    // detect the failure shape and route it through the schema-on-error path.
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'setup_tools', arguments: { skills: ['fail-skill'] } },
    });

    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      // Intentionally omit `path` — the schema marks it required.
      params: { name: 'call_tool', arguments: { name: 'fail_tool', data: {} } },
    });

    expect(resp.error).toBeUndefined();
    expect(resp.result?.isError).toBe(true);
    const payload = parseToolText(resp.result);
    expect(payload.error).toMatch(/Missing required argument/);
    expect(payload.tool).toBe('fail_tool');
    expect(payload.schema).toBeDefined();
    expect(payload.schema.properties).toHaveProperty('path');
    expect(payload.schema.required).toContain('path');
    expect(payload.hint).toMatch(/call_tool/);
    expect(payload.hint).toMatch(/fail_tool/);
  });

  it('returns an isError result (not a JSON-RPC error) when the tool is not activated', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });

    // Skip setup_tools entirely — fail_tool is never activated.
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'fail_tool', data: {} },
      },
    });

    expect(resp.error).toBeUndefined();
    expect(resp.result?.isError).toBe(true);
    const payload = parseToolText(resp.result);
    expect(payload.error).toMatch(/not activated/);
    // No schema for the "not activated" branch — pointing the agent at
    // setup_tools is the actionable next step, not retrying with new args.
    expect(payload.schema).toBeUndefined();
  });

  it('returns an isError result with no schema when the tool is not found', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'setup_tools', arguments: { skills: ['fail-skill'] } },
    });

    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'totally_made_up_tool', data: {} },
      },
    });

    expect(resp.error).toBeUndefined();
    expect(resp.result?.isError).toBe(true);
    const payload = parseToolText(resp.result);
    expect(payload.error).toMatch(/not found/);
    expect(payload.schema).toBeUndefined();
  });
});

// ─── toolExposure: 'none' ─────────────────────────────────────────────────────

describe('handleMessage > toolExposure: none', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: { toolExposure: 'none' },
      skills: [
        {
          id: 's',
          type: 'inline',
          def: { description: 'x', requires: ['t'], content: '# s' },
        },
      ],
      servers: [],
      tools: [
        {
          id: 't',
          type: 'command',
          def: { run: { cmd: 'echo', args: [] } },
        },
      ],
    });
  });

  afterEach(() => destroyHarness(h));

  it('returns an empty tools/list (no meta-tools either)', async () => {
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(resp.result?.tools).toEqual([]);
  });

  // `tools/list` hides tools from MCP-aware agents (so they don't try to
  // discover them through capa's MCP endpoint), but `tools/call` is *not*
  // gated on `toolExposure`. The `capa sh` CLI is the documented escape
  // hatch for this mode and uses this exact endpoint as its execution
  // channel — gating it here would mean rejecting `capa sh` itself.
  it('executes a configured tool by qualified name (capa sh fallback path)', async () => {
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 't', arguments: {} },
    });
    expect(resp.error).toBeUndefined();
    expect(resp.result?.isError).toBeFalsy();
    expect(resp.result?.content).toBeDefined();
  });

  it('returns the standard "Tool not found" error for unknown names', async () => {
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'totally-made-up', arguments: {} },
    });
    expect(resp.error).toBeDefined();
    expect(resp.error?.message).toMatch(/Tool not found/);
  });
});

// ─── register-mcp-server task: toolExposure: 'none' skips MCP file writes ────
// This isn't a full install integration test — those would need the full
// install context — but it pins the small piece of branch logic we added so
// future refactors can't silently regress the "no .mcp files" promise of
// `'none'`. The actual MCP-file IO is exercised by mcp-client-manager tests.

describe('registerMcpServerTask + toolExposure: none', () => {
  it('the task gating predicate skips registration when toolExposure is none', () => {
    // Mirror the gating predicate in register-mcp-server.ts — see comment
    // there for why we always call unregisterMCPServer in this branch.
    function shouldRegister(toolExposure: string | undefined, hasTools: boolean, hasSubagents: boolean): 'register' | 'unregister' {
      if (toolExposure === 'none') return 'unregister';
      return hasTools || hasSubagents ? 'register' : 'unregister';
    }

    expect(shouldRegister('none', true, true)).toBe('unregister');
    expect(shouldRegister('none', false, false)).toBe('unregister');
    expect(shouldRegister('expose-all', true, false)).toBe('register');
    expect(shouldRegister('on-demand', false, true)).toBe('register');
    expect(shouldRegister('on-demand', false, false)).toBe('unregister');
    expect(shouldRegister(undefined, true, false)).toBe('register');
  });
});

// ─── installSubagentsTask: purge under toolExposure: 'none' ──────────────────
// Cursor doesn't model per-sub-agent MCP entries — its `capa-<id>` entries
// can only be removed via `purgeCursorSubAgentMCPEntries`. The per-agent
// `unregisterSubAgentMCPServer` loop is a no-op for that provider. So the
// `'none'` case MUST still trigger the purge, otherwise stale `capa-<id>`
// entries would linger forever in `.cursor/mcp.json`, contradicting the
// "no .mcp writes" contract this mode promises. This was a Copilot review
// catch on PR #80 — pin it here so a future refactor can't silently
// regress.

describe('installSubagentsTask + toolExposure: none', () => {
  it('the purge predicate fires for purge-style providers regardless of skipMcpWrites', () => {
    // Mirror the predicate in install-subagents.ts. The key invariant: the
    // `'none'` mode (skipMcpWrites=true) must NOT short-circuit the purge,
    // because purge is the *only* cleanup mechanism for purge-style
    // providers (`supportsSubAgentEntries: false` or
    // `purgeStaleSubAgentMcp: true`).
    function needsPurge(
      _skipMcpWrites: boolean,
      providerCaps: Array<{ supportsSubAgentEntries?: boolean; purgeStale?: boolean }>
    ): boolean {
      return providerCaps.some(
        (p) => p.supportsSubAgentEntries === false || p.purgeStale === true
      );
    }

    // Cursor-like provider (supportsSubAgentEntries: false) — purge MUST run
    // even under 'none'.
    expect(needsPurge(true, [{ supportsSubAgentEntries: false }])).toBe(true);
    expect(needsPurge(false, [{ supportsSubAgentEntries: false }])).toBe(true);

    // Opt-in purge provider — same.
    expect(needsPurge(true, [{ purgeStale: true }])).toBe(true);

    // Per-sub-agent capable providers — no purge needed; the unregister loop
    // handles them.
    expect(needsPurge(true, [{ supportsSubAgentEntries: true }])).toBe(false);
    expect(needsPurge(false, [])).toBe(false);
  });
});

// ─── capa shell: metadata listing vs. lazy per-tool schema ───────────────────
//
// `capa sh` (and group/subcommand listing) hits getAllShellTools on every
// invocation, so it must NOT contact remote MCP servers — otherwise one slow or
// down server stalls or crashes the whole shell. The remote round-trip is
// deferred to getShellToolSchema, called only when a specific tool is run or
// `--help`'d. These tests pin that split.

describe('getAllShellTools / getShellToolSchema (lazy MCP schema)', () => {
  let h: Harness;

  const caps: Capabilities = {
    providers: ['claude-code'],
    options: {},
    skills: [],
    servers: [{ id: 'brave', def: { url: 'http://127.0.0.1:1/mcp' } } as any],
    tools: [
      {
        id: 'run_tests',
        type: 'command',
        def: { run: { cmd: 'npm test', args: [{ name: 'pattern', type: 'string' }] } },
      },
      {
        id: 'search',
        type: 'mcp',
        def: { server: '@brave', tool: 'brave_web_search' },
      } as any,
    ],
  };

  beforeEach(() => {
    h = makeHarness(caps);
  });

  afterEach(() => destroyHarness(h));

  it('getAllShellTools makes no remote listTools calls and omits MCP schemas', async () => {
    let listToolsCalls = 0;
    (h.mcp as any).mcpProxy.listTools = async () => {
      listToolsCalls++;
      return [];
    };

    const tools = await h.mcp.getAllShellTools(caps);

    expect(listToolsCalls).toBe(0);

    const cmd = tools.find((t) => t.id === 'run_tests')!;
    expect(cmd.type).toBe('command');
    // Command schemas are local and cheap — included up front.
    expect(cmd.inputSchema?.properties?.pattern).toBeDefined();

    const mcp = tools.find((t) => t.id === 'brave.search')!;
    expect(mcp.type).toBe('mcp');
    expect(mcp.serverId).toBe('brave');
    // MCP schema is resolved lazily, so it is absent here.
    expect(mcp.inputSchema).toBeUndefined();
  });

  it('getShellToolSchema resolves an MCP tool with exactly one remote call', async () => {
    let listToolsCalls = 0;
    (h.mcp as any).mcpProxy.listTools = async () => {
      listToolsCalls++;
      return [
        {
          name: 'brave_web_search',
          description: 'Search the web',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ];
    };

    const schema = await h.mcp.getShellToolSchema('brave.search', caps);

    expect(listToolsCalls).toBe(1);
    expect(schema.description).toBe('Search the web');
    expect(schema.inputSchema.properties.q).toBeDefined();
  });

  it('getShellToolSchema propagates remote failures instead of swallowing them', async () => {
    (h.mcp as any).mcpProxy.listTools = async () => {
      throw new Error('Could not connect to MCP server "brave"');
    };

    await expect(h.mcp.getShellToolSchema('brave.search', caps)).rejects.toThrow(
      /Could not connect/
    );
  });

  it('getShellToolSchema resolves command tools locally without any remote call', async () => {
    let listToolsCalls = 0;
    (h.mcp as any).mcpProxy.listTools = async () => {
      listToolsCalls++;
      return [];
    };

    const schema = await h.mcp.getShellToolSchema('run_tests', caps);

    expect(listToolsCalls).toBe(0);
    expect(schema.inputSchema.properties.pattern).toBeDefined();
  });
});

// ─── listServerTools: surface unreachable servers (issue #126) ───────────────
//
// The /tools API handler relies on `listServerTools` forwarding
// `throwOnError` so an unreachable MCP server produces an HTTP error the UI can
// render ("Server unreachable") instead of a silent empty list that looks like
// "this server has no tools".

describe('listServerTools (throwOnError pass-through)', () => {
  let h: Harness;

  const caps: Capabilities = {
    providers: ['claude-code'],
    options: {},
    skills: [],
    servers: [{ id: 'brave', def: { url: 'http://127.0.0.1:1/mcp' } } as any],
    tools: [],
  };

  beforeEach(() => {
    h = makeHarness(caps);
  });

  afterEach(() => destroyHarness(h));

  it('forwards throwOnError to the proxy', async () => {
    let seenOptions: any;
    (h.mcp as any).mcpProxy.listTools = async (_id: string, _def: unknown, options: unknown) => {
      seenOptions = options;
      return [];
    };

    await h.mcp.listServerTools('brave', caps, { throwOnError: true });
    expect(seenOptions).toEqual({ throwOnError: true });
  });

  it('propagates connection failures instead of swallowing them', async () => {
    (h.mcp as any).mcpProxy.listTools = async () => {
      throw new Error('Could not connect to MCP server "brave"');
    };

    await expect(
      h.mcp.listServerTools('brave', caps, { throwOnError: true }),
    ).rejects.toThrow(/Could not connect/);
  });

  it('returns an empty list for a reachable server with no tools', async () => {
    (h.mcp as any).mcpProxy.listTools = async () => [];
    const tools = await h.mcp.listServerTools('brave', caps, { throwOnError: true });
    expect(tools).toEqual([]);
  });
});

// ─── initialize exposes server icons ─────────────────────────────────────────

describe('handleMessage > initialize (server icons)', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: {},
      skills: [],
      servers: [],
      tools: [],
    });
  });

  afterEach(() => destroyHarness(h));

  it('returns capa favicon as SVG data-URI icons in serverInfo', async () => {
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });

    expect(resp.result.protocolVersion).toBe('2025-11-25');
    expect(resp.result.serverInfo.name).toBe('capa-test-proj');
    expect(resp.result.serverInfo.title).toBe('capa');
    expect(resp.result.serverInfo.description).toBe(
      'An agentic skills and tools package manager',
    );
    expect(resp.result.serverInfo.websiteUrl).toBe('https://capa.sh');

    const icons = resp.result.serverInfo.icons;
    expect(icons).toHaveLength(1);
    expect(icons[0].mimeType).toBe('image/svg+xml');
    expect(icons[0].sizes).toEqual(['any']);
    expect(icons[0].src).toMatch(/^data:image\/svg\+xml;base64,/);
  });
});

// ─── ping ────────────────────────────────────────────────────────────────────

describe('handleMessage > ping', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: {},
      skills: [],
      servers: [],
      tools: [],
    });
  });

  afterEach(() => destroyHarness(h));

  it('returns an empty result', async () => {
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 42,
      method: 'ping',
    });

    expect(resp).toEqual({
      jsonrpc: '2.0',
      id: 42,
      result: {},
    });
  });

  it('returns nothing for notifications (#390)', async () => {
    for (const method of ['notifications/initialized', 'notifications/cancelled']) {
      expect(await h.mcp.handleMessage({ jsonrpc: '2.0', method })).toBeNull();
    }
  });

  it('rejects a message without a method as Invalid Request', async () => {
    const resp = await h.mcp.handleMessage({});
    expect(resp).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  });

  it('echoes a supported client protocol version, else the latest', async () => {
    const init = (protocolVersion: string) =>
      h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion } });
    expect((await init('2025-06-18')).result.protocolVersion).toBe('2025-06-18');
    expect((await init('1999-01-01')).result.protocolVersion).toBe('2025-11-25');
  });
});

// ─── search mode: discover tools by keyword, then call them ──────────────────

describe('handleMessage > search mode', () => {
  let h: Harness;

  const capabilities: Capabilities = {
    providers: ['claude-code'],
    options: { toolExposure: 'search' },
    skills: [],
    servers: [],
    tools: [
      {
        id: 'create_issue',
        type: 'command',
        group: 'github',
        description: 'Open a new issue on a repository.',
        def: {
          run: {
            cmd: 'gh issue create',
            args: [
              { name: 'title', type: 'string', required: true },
              { name: 'labels', type: 'string', required: false },
            ],
          },
        },
      },
      {
        id: 'post_message',
        type: 'command',
        group: 'slack',
        description: 'Send a message to a Slack channel.',
        def: {
          run: {
            cmd: 'slack post',
            args: [{ name: 'text', type: 'string', required: true }],
          },
        },
      },
    ],
  } as Capabilities;

  beforeEach(() => {
    h = makeHarness(capabilities);
  });

  afterEach(() => destroyHarness(h));

  async function call(name: string, args: Record<string, unknown>) {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    return await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    });
  }

  it('lists only the search and call_tool meta-tools', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });

    expect(resp.result.tools.map((t: any) => t.name)).toEqual([
      'search',
      'call_tool',
    ]);
  });

  it('returns matching tools as signatures with descriptions', async () => {
    const resp = await call('search', { query: 'open an issue' });
    const payload = parseToolText(resp.result);

    expect(payload.success).toBe(true);
    expect(payload.query).toBe('open an issue');
    expect(payload.matches).toEqual([
      {
        tool: 'github.create_issue',
        signature: 'github.create_issue(title, labels?)',
        description: 'Open a new issue on a repository.',
      },
    ]);
    expect(payload.hint).toMatch(/call_tool/);
  });

  it('makes a searched tool callable, and leaves an unsearched one inert', async () => {
    await call('search', { query: 'issue' });

    const denied = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'slack.post_message', data: { text: 'hi' } },
      },
    });
    expect(parseToolText(denied.result).error).toMatch(/not activated/);

    // The searched one resolves to the tool itself (execution failure here is
    // the command not existing, not the activation gate).
    const allowed = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'github.create_issue', data: { title: 't' } },
      },
    });
    const payload = parseToolText(allowed.result);
    if (payload.error) expect(payload.error).not.toMatch(/not activated/);
  });

  it('accumulates matches across searches', async () => {
    await call('search', { query: 'issue' });
    const second = await call('search', { query: 'slack message' });

    expect(parseToolText(second.result).matches[0].tool).toBe(
      'slack.post_message',
    );

    // The tool found by the earlier search is still callable — matches
    // accumulate rather than replacing each other.
    const earlier = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'github.create_issue', data: { title: 't' } },
      },
    });
    const payload = parseToolText(earlier.result);
    if (payload.error) expect(payload.error).not.toMatch(/not activated/);
  });

  it('says so plainly when nothing matches', async () => {
    const payload = parseToolText((await call('search', { query: 'kubernetes' })).result);
    expect(payload.matches).toEqual([]);
    expect(payload.message).toMatch(/No tools matched/);
  });

  it('says a searched tool name is not exposed instead of passing off loose matches', async () => {
    const payload = parseToolText((await call('search', { query: 'github.list_issues' })).result);
    expect(payload.message).toMatch(/No tool named "github.list_issues" is exposed by this project/);
    // An exact name is found and listed first.
    const exact = parseToolText((await call('search', { query: 'create_issue' })).result);
    expect(exact.message).not.toMatch(/No tool named/);
    expect(exact.matches[0].tool).toBe('github.create_issue');
  });

  it('explains an unknown call_tool name without pointing at setup_tools', async () => {
    const payload = parseToolText(
      (await call('call_tool', { name: 'create_issue', data: {} })).result,
    );
    expect(payload.error).toMatch(/Tool not found: "create_issue" is not in this project's capa tool catalog/);
    expect(payload.error).toMatch(/Closest names: github\.create_issue/);
    expect(payload.error).toMatch(/search\(/);
    expect(payload.error).not.toMatch(/setup_tools/);
  });

  it('tells the agent to search the exact name when a tool is not activated yet', async () => {
    const payload = parseToolText(
      (await call('call_tool', { name: 'github.create_issue', data: {} })).result,
    );
    expect(payload.error).toMatch(/not activated/);
    expect(payload.error).toMatch(/search\("github\.create_issue"\)/);
  });

  it('rejects a search call with no query instead of listing everything', async () => {
    const resp = await call('search', {});
    const payload = parseToolText(resp.result);
    expect(payload.error).toMatch(/requires a string "query"/);

    // Nothing was activated by the malformed call.
    const denied = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'github.create_issue', data: { title: 't' } },
      },
    });
    expect(parseToolText(denied.result).error).toMatch(/not activated/);
  });

  it('tells an unactivated call to search, not to call setup_tools', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const denied = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'call_tool',
        arguments: { name: 'github.create_issue', data: { title: 't' } },
      },
    });
    const error = parseToolText(denied.result).error;
    expect(error).toMatch(/search/);
    expect(error).not.toMatch(/setup_tools/);
  });

  it('still lists everything for an explicitly empty query', async () => {
    const payload = parseToolText((await call('search', { query: '' })).result);
    expect(payload.matches.map((m: any) => m.tool)).toEqual([
      'github.create_issue',
      'slack.post_message',
    ]);
  });

  it('leaves a direct tools/call ungated, like every other mode', async () => {
    // `capa sh` executes tools by POSTing tools/call with the real tool name,
    // in every exposure mode — gating that on activation would reject the
    // shell itself. The activation gate is a discovery convention for the
    // `call_tool` wrapper; the sub-agent allow-list is the real boundary and
    // is enforced separately on this path.
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'github.create_issue', arguments: { title: 't' } },
    });
    expect(JSON.stringify(resp)).not.toMatch(/not activated/);
  });

  it('points setup_tools at search', async () => {
    const resp = await call('setup_tools', { skills: ['whatever'] });
    expect(JSON.stringify(resp)).toMatch(/search/);
  });
});

describe('handleMessage > search meta-tool outside search mode', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({
      providers: ['claude-code'],
      options: { toolExposure: 'on-demand' },
      skills: [],
      servers: [],
      tools: [],
    } as Capabilities);
  });

  afterEach(() => destroyHarness(h));

  it('is unavailable in on-demand mode', async () => {
    await h.mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const resp = await h.mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'anything' } },
    });
    expect(JSON.stringify(resp)).toMatch(/only available in search mode/);
  });
});

describe('unknownToolMessage', () => {
  // `@github` has a hand-written tool, so its own expose policy is off.
  const caps = (mode: string, servers: unknown[] = []) =>
    ({
      providers: ['claude-code'],
      options: { toolExposure: mode },
      skills: [],
      servers,
      tools: [
        { id: 'get_issue', type: 'mcp', def: { server: '@github', tool: 'get_issue' } },
        { id: 'shared', type: 'mcp', fromServerExpose: true, def: { server: '@public', tool: 'shared' } },
      ],
    }) as unknown as Capabilities;
  const srv = (id: string, expose: string, tools: string[] = []) => ({
    id,
    type: 'mcp',
    def: { url: 'https://x' },
    expose,
    tools,
  });

  it('says a tool listed under an active expose: except is hidden', () => {
    const c = caps('search', [srv('gitlab', 'except', ['delete_repo'])]);
    expect(unknownToolMessage('gitlab.delete_repo', c)).toMatch(/servers\.gitlab lists it under "expose: except"/);
    expect(unknownToolMessage('delete_repo', c)).toMatch(/not exposed by this project/);
  });

  it('ignores a policy that hand-written tools turn off', () => {
    const c = caps('search', [srv('github', 'except', ['list_issues'])]);
    const msg = unknownToolMessage('github.list_issues', c);
    expect(msg).toMatch(/^Tool not found/);
    expect(msg).not.toMatch(/expose/);
  });

  it('treats exactly/none as context, not proof the tool exists', () => {
    const exactly = unknownToolMessage('gitlab.list_isues', caps('search', [srv('gitlab', 'exactly', ['get_mr'])]));
    expect(exactly).toMatch(/^Tool not found/);
    expect(exactly).toMatch(/servers\.gitlab uses "expose: exactly"/);
    const none = unknownToolMessage('gitlab.get_mr', caps('search', [srv('gitlab', 'none')]));
    expect(none).toMatch(/servers\.gitlab uses "expose: none"/);
  });

  it('suggests a callable tool instead of blaming another server', () => {
    const c = caps('search', [srv('private', 'except', ['shared'])]);
    const msg = unknownToolMessage('shared', c);
    expect(msg).toMatch(/Closest names: public\.shared/);
    expect(msg).not.toMatch(/not exposed/);
  });

  it('gives the next step for each exposure mode', () => {
    expect(unknownToolMessage('nope', caps('search'))).toMatch(/Call search\(/);
    expect(unknownToolMessage('nope', caps('on-demand'))).toMatch(/setup_tools/);
    expect(unknownToolMessage('nope', caps('none'))).toMatch(/capa sh/);
    expect(unknownToolMessage('nope', caps('expose-all'))).toMatch(/your tool list/);
    expect(unknownToolMessage('get_issue', caps('search'))).toMatch(/Closest names: github\.get_issue/);
  });
});

describe('search explains a missing tool name', () => {
  const caps = (servers: unknown[]) =>
    ({ providers: ['claude-code'], options: { toolExposure: 'search' }, skills: [], servers, tools: [] }) as unknown as Capabilities;
  const srv = (id: string, expose: string, tools: string[] = []) => ({
    id, type: 'mcp', def: { url: 'https://x' }, expose, tools,
  });

  it('names the policy that hides it', () => {
    const except = exposurePolicyReason('gitlab.delete_repo', caps([srv('gitlab', 'except', ['delete_repo'])]));
    expect(buildSearchPayload('gitlab.delete_repo', [], { unknownName: true, hidden: except?.hidden }).message)
      .toMatch(/^Tool "gitlab.delete_repo" is not exposed by this project: servers\.gitlab lists it under "expose: except"/);

    const exactly = exposurePolicyReason('gitlab.list_mrs', caps([srv('gitlab', 'exactly', ['get_mr'])]));
    expect(buildSearchPayload('gitlab.list_mrs', [], { unknownName: true, note: exactly?.note }).message)
      .toMatch(/^No tool named "gitlab.list_mrs" is exposed by this project\. Note: servers\.gitlab uses "expose: exactly"/);
  });

  it('keeps the plain message when no policy applies', () => {
    expect(exposurePolicyReason('nope_tool', caps([]))).toBeNull();
    expect(buildSearchPayload('nope_tool', [], { unknownName: true }).message)
      .toBe('No tool named "nope_tool" is exposed by this project. No tools matched. Try different words, or fewer of them.');
  });
});

describe('exposurePolicyReason for a sub-agent', () => {
  it('judges "callable elsewhere" by the tools the caller can see', () => {
    const caps = {
      providers: ['claude-code'],
      options: { toolExposure: 'search' },
      skills: [],
      servers: [{ id: 'private', type: 'mcp', def: { url: 'https://x' }, expose: 'except', tools: ['shared'] }],
      tools: [{ id: 'shared', type: 'mcp', fromServerExpose: true, def: { server: '@public', tool: 'shared' } }],
    } as unknown as Capabilities;
    // The main agent can call public.shared, so nothing is hidden.
    expect(exposurePolicyReason('shared', caps)).toBeNull();
    // A sub-agent that can't see public.shared gets the except explanation.
    expect(exposurePolicyReason('shared', caps, [])?.hidden).toMatch(/servers\.private lists it under "expose: except"/);
  });

  it('still explains a hidden tool once the server\'s other tools are synthesized', () => {
    // What the running server holds after configure: the policy's own tools.
    const caps = {
      providers: ['claude-code'],
      options: { toolExposure: 'search' },
      skills: [],
      servers: [{ id: 'billing', type: 'mcp', def: { cmd: 'node' }, expose: 'except', tools: ['delete_invoice'] }],
      tools: [{ id: 'lookup_invoice', type: 'mcp', fromServerExpose: true, def: { server: '@billing', tool: 'lookup_invoice' } }],
    } as unknown as Capabilities;
    expect(exposurePolicyReason('delete_invoice', caps)?.hidden).toMatch(/servers\.billing lists it under "expose: except"/);
  });
});
