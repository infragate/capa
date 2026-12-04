import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  parseCapabilitiesFile,
  createDefaultCapabilities,
  writeCapabilitiesFile,
  normalizeCapabilities,
  appendCapabilityEntry,
  removeCapabilityEntry,
  updateCapabilityEntry,
  reorderCapabilityEntries,
  upsertOptions,
  upsertAgents,
  buildCapabilitiesJsonSchema,
  CAPABILITIES_SCHEMA_URL,
} from '../capabilities';
import { logger } from '../logger';
import { walkSchemaFields } from '../config-reference';
import { mkdtempSync, rmSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import type { Capabilities } from '../../types/capabilities';

describe('capabilities', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'capa-capabilities-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('normalizeCapabilities', () => {
    it('throws a clear error for null input', () => {
      expect(() => normalizeCapabilities(null)).toThrow(
        'capabilities file is empty or not a TOML/YAML/JSON object'
      );
    });

    it('throws a clear error for undefined input', () => {
      expect(() => normalizeCapabilities(undefined)).toThrow(
        'capabilities file is empty or not a TOML/YAML/JSON object'
      );
    });

    it('throws a clear error for non-object input', () => {
      expect(() => normalizeCapabilities('not-an-object')).toThrow(
        'capabilities file is empty or not a TOML/YAML/JSON object'
      );
      expect(() => normalizeCapabilities([])).toThrow(
        'capabilities file is empty or not a TOML/YAML/JSON object'
      );
    });

    it('defaults missing skills to an empty array', () => {
      const result = normalizeCapabilities({});
      expect(result.skills).toEqual([]);
    });

    it('defaults missing servers, tools, plugins, rules, subagents, and hooks to empty arrays', () => {
      const result = normalizeCapabilities({});
      expect(result.servers).toEqual([]);
      expect(result.tools).toEqual([]);
      expect(result.plugins).toEqual([]);
      expect(result.rules).toEqual([]);
      expect(result.subagents).toEqual([]);
      expect(result.hooks).toEqual([]);
    });

    it('defaults missing options to an empty object', () => {
      const result = normalizeCapabilities({});
      expect(result.options).toEqual({});
    });

    it('keeps unknown top-level keys and warns', () => {
      const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
      const result = normalizeCapabilities({ unknownKey: 'value', skills: [] }) as Capabilities & {
        unknownKey: string;
      };
      expect(result.unknownKey).toBe('value');
      expect(warnSpy).toHaveBeenCalledWith(
        'capabilities: unknown top-level key "unknownKey"'
      );
      warnSpy.mockRestore();
    });

    it('drops the $schema editor reference without warning', () => {
      const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
      const result = normalizeCapabilities({ $schema: CAPABILITIES_SCHEMA_URL, skills: [] });
      expect('$schema' in result).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('keeps schema/capabilities.schema.json in sync (run scripts/generate-schema.ts)', async () => {
      const committed = JSON.parse(
        await readFile(join(import.meta.dir, '../../../schema/capabilities.schema.json'), 'utf-8'),
      );
      expect(committed).toEqual(buildCapabilitiesJsonSchema());
    });

    it('lets optional fields be null in the JSON Schema, as stripNulls does', () => {
      const servers = (buildCapabilitiesJsonSchema().properties as any).servers.anyOf[0].items;
      expect(servers.properties.description.anyOf).toContainEqual({ type: 'null' });
      expect(servers.properties.id.type).toBe('string');
      expect(servers.properties.id.anyOf).toBeUndefined();
    });

    it('describes every field in the JSON Schema', () => {
      // rules, hooks, agents and servers[].def.oauth2 are loose until Wave 2d,
      // so they have no child fields yet; once tightened, theirs need text too.
      // inline: also the fields of single-key objects (secret sources, { file }).
      const fields = walkSchemaFields(buildCapabilitiesJsonSchema(), { inline: true });
      const missing = fields
        .filter((f) => typeof f.schema.description !== 'string' || !f.schema.description.trim())
        .map((f) => f.path);
      expect(missing).toEqual([]);
      const paths = fields.map((f) => f.path);
      expect(paths).toContain('tools[].def.run.args[].name');
      expect(paths).toContain('servers[].def.env.<key>.fromCommand');
      expect(paths).toContain('options.security.blockedPhrases.file');
    });

    it('lists every value a discriminated field accepts', () => {
      const type = walkSchemaFields(buildCapabilitiesJsonSchema()).find((f) => f.path === 'tools[].type')!;
      expect(type.schema.anyOf.map((s: any) => s.const)).toEqual(['mcp', 'command']);
      expect(type.schema.description).toBeString();
    });

    it('puts field docs and static defaults on the null wrapper, where editors show them', () => {
      const props = buildCapabilitiesJsonSchema().properties as any;
      const options = props.options.allOf?.[0] ?? props.options.anyOf[0];
      const defaults: Record<string, unknown> = {
        toolExposure: 'expose-all',
        agentActivity: true,
        onInstallError: 'warn',
      };
      for (const [key, value] of Object.entries(defaults)) {
        expect(options.properties[key].default).toBe(value);
        expect(options.properties[key].description).toBeString();
        expect(options.properties[key].anyOf[0].description).toBeUndefined();
      }
      const server = props.servers.anyOf[0].items;
      expect(server.properties.expose.default).toBe('all');
      const tool = props.tools.anyOf[0].items.oneOf[0];
      expect(tool.properties.def.properties.formatter.anyOf[0].properties.timeout.default).toBe(3000);
    });

    it('passes through a fully populated valid capabilities object unchanged', () => {
      const capabilities: Capabilities = {
        providers: ['cursor'],
        skills: [
          {
            id: 'my-skill',
            type: 'inline',
            def: { content: '# Skill' },
          },
        ],
        servers: [
          {
            id: 'my-server',
            type: 'mcp',
            def: { url: 'http://localhost:3000' },
          },
        ],
        tools: [
          {
            id: 'my-tool',
            type: 'mcp',
            def: { server: '@my-server', tool: 'search' },
          },
        ],
        plugins: [{ id: 'my-plugin', type: 'github', def: { repo: 'owner/repo' } }],
        options: { toolExposure: 'on-demand' },
        subagents: [
          {
            id: 'researcher',
            skills: ['my-skill'],
            tools: ['my-tool'],
          },
        ],
        rules: [{ id: 'my-rule', type: 'inline', content: 'Always be helpful.' }],
        hooks: [
          {
            id: 'my-hook',
            on: 'sessionStart',
            command: 'echo hello',
          },
        ],
      };

      const result = normalizeCapabilities(capabilities);
      expect(result).toEqual(capabilities);
    });

    it('validates and preserves sub-agent provider allow-lists', () => {
      const result = normalizeCapabilities({
        subagents: [
          {
            id: 'reviewer',
            providers: ['claude-code', 'codex'],
            skills: [],
            tools: [],
          },
        ],
      });

      expect(result.subagents?.[0].providers).toEqual(['claude-code', 'codex']);
      expect(
        normalizeCapabilities({
          subagents: [{ id: 'reviewer', providers: ['CLAUDE-CODE'] }],
        }).subagents?.[0].providers,
      ).toEqual(['claude-code']);
      expect(() =>
        normalizeCapabilities({
          subagents: [{ id: 'reviewer', providers: 'claude-code' }],
        }),
      ).toThrow(/subagents\.0\.providers/);
      expect(() =>
        normalizeCapabilities({
          subagents: [{ id: 'reviewer', providers: [''] }],
        }),
      ).toThrow(/subagents\.0\.providers\.0/);
      expect(() =>
        normalizeCapabilities({
          subagents: [{ id: 'reviewer', providers: ['not-a-provider'] }],
        }),
      ).toThrow(/subagents\.0\.providers\.0: Unknown provider: not-a-provider/);
    });

    it('normalizes legacy oauth2 aliases on servers at load', () => {
      const result = normalizeCapabilities({
        skills: [],
        servers: [
          {
            id: 'slack',
            type: 'mcp',
            def: {
              url: 'https://mcp.slack.com/mcp',
              oauth2: {
                client_id: 'legacy-app',
                callback_port: 3118,
                authorizationUrl: 'https://auth.example/authorize',
                tokenUrl: 'https://auth.example/token',
              },
            },
          },
        ],
        tools: [],
      });
      expect(result.servers[0].def.oauth2).toEqual({
        clientId: 'legacy-app',
        callbackPort: 3118,
        authorizationEndpoint: 'https://auth.example/authorize',
        tokenEndpoint: 'https://auth.example/token',
      });
    });

    it('accepts the none opt-out and keeps tools tied to except/exactly', () => {
      const withExtra = (extra: Record<string, unknown>) => ({
        servers: [
          { id: 's', type: 'mcp', def: { url: 'https://example.test/mcp' }, ...extra },
        ],
      });

      expect(
        normalizeCapabilities(withExtra({ expose: 'none' })).servers[0].expose,
      ).toBe('none');
      // Omitted stays omitted — `all` is the default, not something capa writes.
      expect(normalizeCapabilities(withExtra({})).servers[0].expose).toBeUndefined();
      expect(() =>
        normalizeCapabilities(withExtra({ expose: 'none', tools: ['a'] })),
      ).toThrow(/only applies to expose/);
    });

    it('validates expose/tools combinations on plugin servers too', () => {
      const plugin = (servers: Record<string, unknown>) => ({
        plugins: [{ type: 'github', def: { repo: 'o/r' }, servers }],
      });

      expect(() =>
        normalizeCapabilities(plugin({ slack: { expose: 'exactly' } })),
      ).toThrow(/needs a "tools" list/);
      expect(() =>
        normalizeCapabilities(plugin({ slack: { expose: 'all', tools: ['a'] } })),
      ).toThrow(/only applies to expose/);
      expect(() =>
        normalizeCapabilities(plugin({ slack: { tools: ['a'] } })),
      ).toThrow(/only applies to expose/);
      expect(
        normalizeCapabilities(
          plugin({ slack: { as: 'slack', expose: 'except', tools: ['rm'] } }),
        ).plugins?.[0]?.servers?.slack,
      ).toEqual({ as: 'slack', expose: 'except', tools: ['rm'] });
    });

    it('rejects MCP servers missing both url and cmd', () => {
      expect(() =>
        normalizeCapabilities({
          servers: [{ id: 'bad', type: 'mcp', def: {} }],
        }),
      ).toThrow(/url or cmd/);
    });
  });

  describe('null fields read as absent', () => {
    it('accepts a server whose description is an explicit null', () => {
      const caps = normalizeCapabilities({
        providers: ['claude-code'],
        servers: [
          {
            id: 'sharecube',
            type: 'mcp',
            def: { url: 'https://example.test/mcp' },
            description: null,
          },
        ],
      });

      expect(caps.servers[0].id).toBe('sharecube');
      expect(caps.servers[0].description).toBeUndefined();
    });

    it('keeps a null that is a tool default, not an absent field', () => {
      const caps = normalizeCapabilities({
        providers: ['claude-code'],
        servers: [{ id: 's', type: 'mcp', def: { url: 'https://example.test/mcp' } }],
        tools: [
          {
            id: 'search',
            type: 'mcp',
            def: { server: '@s', tool: 'search', defaults: { filter: null } },
          },
          {
            id: 'run',
            type: 'command',
            def: {
              run: {
                cmd: 'echo',
                args: [{ name: 'mode', type: 'string', default: null }],
              },
            },
          },
        ],
      });

      expect((caps.tools[0].def as any).defaults).toEqual({ filter: null });
      expect((caps.tools[1].def as any).run.args[0].default).toBeNull();
    });

    it('rejects a sub-agent nativeTools value that is not a list of strings', async () => {
      const file = join(tempDir, 'capabilities.yaml');
      await writeFile(
        file,
        [
          'skills: []',
          'servers: []',
          'tools: []',
          'subagents:',
          '  - id: watcher',
          '    skills: []',
          '    tools: []',
          '    nativeTools:',
          '      length: 1',
          '',
        ].join('\n'),
      );

      // Without this the bad value reaches the renderer and throws mid-install.
      await expect(parseCapabilitiesFile(file, 'yaml')).rejects.toThrow();
    });

    it('accepts servers contributed by every plugin manifest format', async () => {
      const file = join(tempDir, 'capabilities.yaml');
      for (const provider of ['claude', 'cursor', 'agent-plugins'] as const) {
        await writeFile(
          file,
          [
            'skills: []',
            'tools: []',
            'servers:',
            '  - id: envoy',
            '    type: mcp',
            '    def:',
            '      url: https://mcp.example.com/mcp',
            '    sourcePlugin:',
            '      id: envoy',
            '      name: envoy',
            `      provider: ${provider}`,
            '',
          ].join('\n'),
        );
        const parsed = await parseCapabilitiesFile(file, 'yaml');
        expect(parsed.servers[0]?.sourcePlugin?.provider).toBe(provider);
      }
    });

    it('rejects a non-string sub-agent model', async () => {
      const file = join(tempDir, 'capabilities.yaml');
      await writeFile(
        file,
        [
          'skills: []',
          'servers: []',
          'tools: []',
          'subagents:',
          '  - id: watcher',
          '    skills: []',
          '    tools: []',
          '    model: 5',
          '',
        ].join('\n'),
      );

      await expect(parseCapabilitiesFile(file, 'yaml')).rejects.toThrow();
    });

    it('accepts a bare "description:" key in YAML (parses as null)', async () => {
      const file = join(tempDir, 'capabilities.yaml');
      await writeFile(
        file,
        [
          'providers:',
          '  - claude-code',
          'servers:',
          '  - id: sharecube',
          '    type: mcp',
          '    description:',
          '    def:',
          '      url: https://example.test/mcp',
          '',
        ].join('\n'),
      );

      const caps = await parseCapabilitiesFile(file, 'yaml');
      expect(caps.servers[0].description).toBeUndefined();
    });
  });

  describe('createDefaultCapabilities', () => {
    it('should create default capabilities structure', () => {
      const capabilities = createDefaultCapabilities();
      
      expect(capabilities).toBeDefined();
      expect(capabilities.providers).toBeUndefined();
      expect(capabilities.skills).toBeArray();
      expect(capabilities.servers).toBeArray();
      expect(capabilities.tools).toBeArray();
    });

    it('should include default skills', () => {
      const capabilities = createDefaultCapabilities();

      expect(capabilities.skills.length).toBeGreaterThan(0);
      const abilityManager = capabilities.skills.find(s => s.id === 'capabilities-manager');
      expect(abilityManager).toBeDefined();
    });

    it('should include the bootstrap skill so new projects can capify existing setups', () => {
      const capabilities = createDefaultCapabilities();

      const bootstrap = capabilities.skills.find(s => s.id === 'bootstrap');
      expect(bootstrap).toBeDefined();
      expect(bootstrap?.type).toBe('github');
      expect((bootstrap?.def as { repo?: string })?.repo).toBe('infragate/capa@bootstrap');
    });

    it('should start with an empty tools array', () => {
      const capabilities = createDefaultCapabilities();
      expect(capabilities.tools).toBeArray();
      expect(capabilities.tools.length).toBe(0);
    });

    it('should set toolExposure to search', () => {
      const capabilities = createDefaultCapabilities();
      expect(capabilities.options?.toolExposure).toBe('search');
    });
  });

  describe('writeCapabilitiesFile and parseCapabilitiesFile', () => {
    it('should write and parse JSON capabilities file', async () => {
      const capabilities = createDefaultCapabilities();
      const filePath = join(tempDir, 'capabilities.json');
      
      await writeCapabilitiesFile(filePath, 'json', capabilities);
      const parsed = await parseCapabilitiesFile(filePath, 'json');

      expect(parsed).toEqual({
        ...capabilities,
        plugins: [],
        rules: [],
        subagents: [],
        hooks: [],
      });
    });

    it('should write and parse YAML capabilities file', async () => {
      const capabilities = createDefaultCapabilities();
      const filePath = join(tempDir, 'capabilities.yaml');
      
      await writeCapabilitiesFile(filePath, 'yaml', capabilities);
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');

      expect(await readFile(filePath, 'utf-8')).toStartWith(
        `# yaml-language-server: $schema=${CAPABILITIES_SCHEMA_URL}
`,
      );

      expect(parsed).toEqual({
        ...capabilities,
        plugins: [],
        rules: [],
        subagents: [],
        hooks: [],
      });
    });

    it('should write and parse TOML capabilities file', async () => {
      const capabilities = createDefaultCapabilities();
      const filePath = join(tempDir, 'capabilities.toml');

      await writeCapabilitiesFile(filePath, 'toml', capabilities);
      const parsed = await parseCapabilitiesFile(filePath, 'toml');

      expect(parsed.skills?.map((s) => s.id)).toEqual(
        capabilities.skills.map((s) => s.id),
      );
      expect(await readFile(filePath, 'utf-8')).toStartWith(`#:schema ${CAPABILITIES_SCHEMA_URL}
`);
      expect(parsed.options?.toolExposure).toBe('search');
      expect(parsed.servers).toEqual([]);
      expect(parsed.plugins).toEqual([]);
    });

    it('appends a skill entry to a TOML capabilities file', async () => {
      const filePath = join(tempDir, 'capabilities.toml');
      await writeCapabilitiesFile(filePath, 'toml', {
        skills: [],
        servers: [],
        tools: [],
      });
      await appendCapabilityEntry(filePath, 'toml', 'skills', {
        id: 'extra',
        type: 'inline',
        def: { content: '# Extra' },
      });
      const parsed = await parseCapabilitiesFile(filePath, 'toml');
      expect(parsed.skills).toHaveLength(1);
      expect(parsed.skills[0].id).toBe('extra');
    });

    it('rejects meaningful nulls before a fresh TOML write changes the file', async () => {
      const filePath = join(tempDir, 'null.toml');
      const original = '# original\nskills = []\n';
      await Bun.write(filePath, original);
      await expect(writeCapabilitiesFile(filePath, 'toml', { skills: [], servers: [], tools: [{ id: 'find', type: 'mcp', def: { server: '@s', tool: 'find', defaults: { filter: null } } }] })).rejects.toThrow(/tools\[0\].def.defaults.filter/);
      expect(await Bun.file(filePath).text()).toBe(original);
    });

    it('validates patched numeric arrays with the production TOML reader before writing', async () => {
      const filePath = join(tempDir, 'numeric.toml');
      const original = '# keep\nskills = []\ntools = []\n';
      await Bun.write(filePath, original);
      await expect(appendCapabilityEntry(filePath, 'toml', 'tools', { id: 'find', type: 'mcp', def: { server: '@s', tool: 'find', defaults: { range: [1, 2.5] } } })).rejects.toThrow(/TOML.*(reader|represent|compatib)/i);
      expect(await Bun.file(filePath).text()).toBe(original);
    });

    it('omits optional nulls while preserving comments in TOML edits', async () => {
      const filePath = join(tempDir, 'optional.toml');
      await Bun.write(filePath, '# keep\nskills = []\n');
      await appendCapabilityEntry(filePath, 'toml', 'skills', { id: 'extra', type: 'inline', def: { content: 'hi', description: null } } as never);
      expect(await Bun.file(filePath).text()).toContain('# keep');
      const parsed = await parseCapabilitiesFile(filePath, 'toml');
      expect(parsed.skills[0].def.description).toBeUndefined();
    });

    it('preserves supported nested arrays and rejects null array elements without writing', async () => {
      const filePath = join(tempDir, 'arrays.toml');
      await writeCapabilitiesFile(filePath, 'toml', { skills: [], servers: [], tools: [] });
      await appendCapabilityEntry(filePath, 'toml', 'tools', { id: 'find', type: 'mcp', def: { server: '@s', tool: 'find', defaults: { groups: [[1], ['two']] } } });
      const tool = (await parseCapabilitiesFile(filePath, 'toml')).tools[0];
      expect(tool.type).toBe('mcp');
      if (tool.type !== 'mcp') throw new Error('Expected MCP tool');
      expect(tool.def.defaults).toEqual({ groups: [[1], ['two']] });
      const original = await Bun.file(filePath).text();
      await expect(appendCapabilityEntry(filePath, 'toml', 'tools', { id: 'bad', type: 'mcp', def: { server: '@s', tool: 'find', defaults: { groups: [1, null, 2] } } })).rejects.toThrow(/groups\[1\]/);
      expect(await Bun.file(filePath).text()).toBe(original);
    });

    it('rejects unsupported programmatic objects before normalization can erase them', async () => {
      const filePath = join(tempDir, 'objects.toml');
      const original = '# unchanged\nskills = []\n';
      for (const value of [new Map([['key', 'value']]), new Set(['value']), /value/, new Uint8Array([1, 2])]) {
        await Bun.write(filePath, original);
        await expect(writeCapabilitiesFile(filePath, 'toml', { skills: [], servers: [], tools: [{ id: 'find', type: 'mcp', def: { server: '@s', tool: 'find', defaults: { value } } }] })).rejects.toThrow(/unsupported.*object|object.*TOML/i);
        expect(await Bun.file(filePath).text()).toBe(original);
      }
    });

    it('preserves TOML datetimes during an unrelated edit', async () => {
      const filePath = join(tempDir, 'datetime.toml');
      await Bun.write(filePath, '# keep datetime\nstamp = 1979-05-27T07:32:00Z\nskills = []\n');
      await appendCapabilityEntry(filePath, 'toml', 'skills', { id: 'extra', type: 'inline', def: { content: 'hi' } });
      const content = await Bun.file(filePath).text();
      expect(content).toContain('stamp = 1979-05-27T07:32:00Z');
      expect(content).toContain('# keep datetime');
    });

    it('preserves TOML comments across append and upsertOptions', async () => {
      const filePath = join(tempDir, 'commented.toml');
      await Bun.write(
        filePath,
        [
          '# keep me above skills',
          'providers = ["cursor"]',
          '',
          '[[skills]]',
          'id = "keep"',
          'type = "inline"',
          'def = {content = "a"}',
          '',
        ].join('\n'),
      );

      await appendCapabilityEntry(filePath, 'toml', 'skills', {
        id: 'extra',
        type: 'inline',
        def: { content: 'b' },
      });
      await upsertOptions(filePath, 'toml', { toolExposure: 'search' });

      const rewritten = await Bun.file(filePath).text();
      expect(rewritten).toContain('# keep me above skills');
      const parsed = await parseCapabilitiesFile(filePath, 'toml');
      expect(parsed.skills.map((s) => s.id)).toEqual(['keep', 'extra']);
      expect(parsed.options?.toolExposure).toBe('search');
    });

    it('preserves YAML comments across append and upsertOptions', async () => {
      const filePath = join(tempDir, 'commented.yaml');
      await Bun.write(
        filePath,
        [
          '# keep me above skills',
          'providers:',
          '  - cursor',
          '',
          'options:',
          '  toolExposure: on-demand # inline option comment',
          '',
          'skills:',
          '  - id: keep',
          '    type: inline',
          '    def:',
          '      content: a',
          '',
        ].join('\n'),
      );

      await appendCapabilityEntry(filePath, 'yaml', 'skills', {
        id: 'extra',
        type: 'inline',
        def: { content: 'b' },
      });
      await upsertOptions(filePath, 'yaml', { toolExposure: 'search' });

      const rewritten = await Bun.file(filePath).text();
      expect(rewritten).toContain('# keep me above skills');
      expect(rewritten).toContain('# inline option comment');
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.skills.map((s) => s.id)).toEqual(['keep', 'extra']);
      expect(parsed.options?.toolExposure).toBe('search');
    });

    it('should parse MCP env/headers secret source objects', async () => {
      const filePath = join(tempDir, 'secret-sources.yaml');
      await writeFile(
        filePath,
        `providers: [cursor]
skills: []
tools: []
servers:
  - id: brave
    type: mcp
    def:
      cmd: npx
      env:
        LITERAL: ${'${BraveApiKey}'}
        FROM_ENV:
          fromEnv: BRAVE_API_KEY
        FROM_CMD:
          fromCommand: op read "op://Vault/Item/credential"
        FROM_FILE:
          fromFile: ./secrets/token
  - id: remote
    type: mcp
    def:
      url: https://mcp.example.com
      headers:
        Authorization:
          fromEnv: MCP_BEARER
`,
      );
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.servers[0].def.env).toEqual({
        LITERAL: '${BraveApiKey}',
        FROM_ENV: { fromEnv: 'BRAVE_API_KEY' },
        FROM_CMD: { fromCommand: 'op read "op://Vault/Item/credential"' },
        FROM_FILE: { fromFile: './secrets/token' },
      });
      expect(parsed.servers[1].def.headers).toEqual({
        Authorization: { fromEnv: 'MCP_BEARER' },
      });
    });

    it('should write JSON with proper formatting', async () => {
      const capabilities: Capabilities = {
        providers: ['test-client'],
        skills: [],
        servers: [],
        tools: [],
      };
      const filePath = join(tempDir, 'capabilities.json');
      
      await writeCapabilitiesFile(filePath, 'json', capabilities);
      const content = await Bun.file(filePath).text();
      
      expect(content).toContain('"providers"');
      expect(content).toContain('"test-client"');
      // Check for proper indentation
      expect(content).toContain('  ');
    });

    it('should handle custom capabilities', async () => {
      const capabilities: Capabilities = {
        providers: ['custom-client'],
        skills: [
          {
            id: 'custom-skill',
            type: 'github',
            def: {
              repo: 'owner/my-package',
              description: 'Custom skill',
            },
          },
        ],
        servers: [],
        tools: [
          {
            id: 'custom-tool',
            type: 'command',
            def: {
              run: {
                cmd: 'echo',
                args: [
                  {
                    name: 'message',
                    type: 'string',
                    description: 'Message to echo',
                    required: true,
                  },
                ],
              },
            },
          },
        ],
      };
      
      const jsonPath = join(tempDir, 'custom.json');
      await writeCapabilitiesFile(jsonPath, 'json', capabilities);
      const parsedJson = await parseCapabilitiesFile(jsonPath, 'json');
      
      expect(parsedJson.skills[0].id).toBe('custom-skill');
      expect(parsedJson.tools[0].id).toBe('custom-tool');
    });
  });

  describe('appendCapabilityEntry', () => {
    it('appends to an empty `[]` section in block style, not inline', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await writeFile(filePath, 'servers: []\ntools: [ existing ]\n');
      await appendCapabilityEntry(filePath, 'yaml', 'servers', {
        id: 'fx',
        type: 'mcp',
        def: { cmd: 'bun', args: ['server.ts'] },
      } as never);
      const text = await Bun.file(filePath).text();
      expect(text).toContain('servers:\n  - id: fx\n');
      expect(text).not.toContain('[ {');
      // A non-empty flow list the user wrote stays as they wrote it.
      expect(text).toContain('tools: [ existing ]');
    });

    it('preserves comments and key order when appending to YAML (#93)', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      const original = [
        '# Top-level comment that must survive',
        'options:',
        '  toolExposure: on-demand # inline comment',
        'skills:',
        '  # existing skill below',
        '  - id: first-skill',
        '    type: github',
        '    def:',
        '      repo: owner/first',
        'servers: []',
        '',
      ].join('\n');
      await Bun.write(filePath, original);

      await appendCapabilityEntry(filePath, 'yaml', 'skills', {
        id: 'second-skill',
        type: 'github',
        def: { repo: 'owner/second' },
      });

      const content = await Bun.file(filePath).text();

      // Comments survive
      expect(content).toContain('# Top-level comment that must survive');
      expect(content).toContain('# inline comment');
      expect(content).toContain('# existing skill below');

      // Original ordering is intact: options block precedes skills, which precedes servers
      expect(content.indexOf('options:')).toBeLessThan(content.indexOf('skills:'));
      expect(content.indexOf('skills:')).toBeLessThan(content.indexOf('servers:'));

      // The new entry was appended and parses correctly
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.skills.map(s => s.id)).toEqual(['first-skill', 'second-skill']);
    });

    it('creates the section when it is missing (YAML)', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(filePath, 'options:\n  toolExposure: on-demand\n');

      await appendCapabilityEntry(filePath, 'yaml', 'plugins', {
        id: 'p1',
        type: 'github',
        def: { repo: 'owner/repo' },
      });

      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.plugins?.map(p => p.id)).toEqual(['p1']);
    });

    it('appends to JSON capabilities files', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await writeCapabilitiesFile(filePath, 'json', createDefaultCapabilities());

      await appendCapabilityEntry(filePath, 'json', 'tools', {
        id: 't1',
        type: 'mcp',
        def: { server: '@srv', tool: 'search' },
      });

      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.tools.map(t => t.id)).toEqual(['t1']);
    });
  });

  describe('removeCapabilityEntry', () => {
    it('removes matching YAML entries while preserving comments', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(
        filePath,
        [
          '# keep me',
          'skills:',
          '  - id: keep',
          '    type: inline',
          '    def:',
          '      content: a',
          '  - id: drop',
          '    type: inline',
          '    def:',
          '      content: b',
          '',
        ].join('\n'),
      );

      const removed = await removeCapabilityEntry(
        filePath,
        'yaml',
        'skills',
        (e) => e.id === 'drop',
      );
      expect(removed).toBe(1);

      const content = await Bun.file(filePath).text();
      expect(content).toContain('# keep me');
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.skills.map((s) => s.id)).toEqual(['keep']);
    });

    it('removes matching JSON entries', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await writeCapabilitiesFile(filePath, 'json', {
        skills: [
          { id: 'a', type: 'inline', def: { content: 'a' } },
          { id: 'b', type: 'inline', def: { content: 'b' } },
        ],
        servers: [],
        tools: [],
      });

      const removed = await removeCapabilityEntry(
        filePath,
        'json',
        'skills',
        (e) => e.id === 'a',
      );
      expect(removed).toBe(1);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.skills.map((s) => s.id)).toEqual(['b']);
    });

    it('returns 0 when section is missing', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(filePath, 'options:\n  toolExposure: on-demand\n');
      const removed = await removeCapabilityEntry(
        filePath,
        'yaml',
        'hooks',
        () => true,
      );
      expect(removed).toBe(0);
    });
  });

  describe('updateCapabilityEntry', () => {
    it('updates the first matching YAML entry', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(
        filePath,
        [
          'skills:',
          '  - id: s1',
          '    type: inline',
          '    def:',
          '      content: old',
          '',
        ].join('\n'),
      );

      const ok = await updateCapabilityEntry(
        filePath,
        'yaml',
        'skills',
        (e) => e.id === 's1',
        (e) => ({
          ...e,
          def: { ...(e.def as object), content: 'new', description: 'updated' },
        }),
      );
      expect(ok).toBe(true);
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.skills[0].def.content).toBe('new');
      expect(parsed.skills[0].def.description).toBe('updated');
    });

    it('updates matching JSON entries', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await writeCapabilitiesFile(filePath, 'json', {
        skills: [],
        servers: [],
        tools: [
          {
            id: 't1',
            type: 'mcp',
            def: { server: '@srv', tool: 'search' },
            description: 'old',
          },
        ],
      });

      const ok = await updateCapabilityEntry(
        filePath,
        'json',
        'tools',
        (e) => e.id === 't1',
        (e) => ({ ...e, description: 'new' }),
      );
      expect(ok).toBe(true);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.tools[0].description).toBe('new');
    });

    it('returns false when no match', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(filePath, 'skills: []\n');
      const ok = await updateCapabilityEntry(
        filePath,
        'yaml',
        'skills',
        (e) => e.id === 'missing',
        (e) => e,
      );
      expect(ok).toBe(false);
    });
  });

  describe('upsertOptions', () => {
    it('merges options into YAML and preserves other keys', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(
        filePath,
        [
          '# header',
          'options:',
          '  toolExposure: on-demand',
          'skills: []',
          '',
        ].join('\n'),
      );

      await upsertOptions(filePath, 'yaml', {
        toolExposure: 'expose-all',
        requiresCommands: [{ cli: 'git', description: 'Git CLI' }],
      });

      const content = await Bun.file(filePath).text();
      expect(content).toContain('# header');
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.options?.toolExposure).toBe('expose-all');
      expect(parsed.options?.requiresCommands).toEqual([
        { cli: 'git', description: 'Git CLI' },
      ]);
    });

    it('creates options when missing (JSON)', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(filePath, JSON.stringify({ skills: [], servers: [], tools: [] }));

      await upsertOptions(filePath, 'json', { toolExposure: 'none' });
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.options?.toolExposure).toBe('none');
    });

    it('removes a key when patch value is undefined', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await writeCapabilitiesFile(filePath, 'json', {
        skills: [],
        servers: [],
        tools: [],
        options: {
          toolExposure: 'on-demand',
          requiresCommands: [{ cli: 'node' }],
        },
      });

      await upsertOptions(filePath, 'json', {
        requiresCommands: undefined,
      });
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.options?.toolExposure).toBe('on-demand');
      expect(parsed.options?.requiresCommands).toBeUndefined();
    });
  });

  describe('reorderCapabilityEntries', () => {
    it('reorders YAML entries while preserving comments', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      const original = [
        'skills:',
        '  # keep me',
        '  - id: alpha',
        '    type: inline',
        '  - id: beta',
        '    type: inline',
        '  - id: gamma',
        '    type: inline',
        '',
      ].join('\n');
      await Bun.write(filePath, original);

      await reorderCapabilityEntries(filePath, 'yaml', 'skills', ['gamma', 'alpha', 'beta']);

      const content = await Bun.file(filePath).text();
      expect(content).toContain('# keep me');
      expect(content.indexOf('id: gamma')).toBeLessThan(content.indexOf('id: alpha'));
      expect(content.indexOf('id: alpha')).toBeLessThan(content.indexOf('id: beta'));

      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.skills.map((s: { id: string }) => s.id)).toEqual([
        'gamma',
        'alpha',
        'beta',
      ]);
    });

    it('reorders JSON entries', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(
        filePath,
        JSON.stringify({
          skills: [
            { id: 'a', type: 'inline' },
            { id: 'b', type: 'inline' },
            { id: 'c', type: 'inline' },
          ],
          servers: [],
          tools: [],
        }),
      );

      await reorderCapabilityEntries(filePath, 'json', 'skills', ['c', 'a', 'b']);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.skills.map((s: { id: string }) => s.id)).toEqual(['c', 'a', 'b']);
    });

    it('reorders tools with duplicate ids using server+tool keys', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(
        filePath,
        JSON.stringify({
          skills: [],
          servers: [],
          tools: [
            {
              id: 'search',
              type: 'mcp',
              def: { server: '@owl', tool: 'search' },
            },
            {
              id: 'search',
              type: 'mcp',
              def: { server: '@other', tool: 'search' },
            },
            {
              id: 'ping',
              type: 'mcp',
              def: { server: '@owl', tool: 'ping' },
            },
          ],
        }),
      );

      await reorderCapabilityEntries(filePath, 'json', 'tools', [
        'search::other::search',
        'ping::owl::ping',
        'search::owl::search',
      ]);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(
        parsed.tools.map((t) => {
          const def = t.def as { server: string; tool: string };
          return [t.id, def.server, def.tool];
        }),
      ).toEqual([
        ['search', '@other', 'search'],
        ['ping', '@owl', 'ping'],
        ['search', '@owl', 'search'],
      ]);
    });

    it('ignores plugin-prefixed skill keys and reorders authored skills', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(
        filePath,
        JSON.stringify({
          skills: [
            { id: 'alpha', type: 'inline' },
            { id: 'beta', type: 'inline' },
          ],
          servers: [],
          tools: [],
        }),
      );

      await reorderCapabilityEntries(filePath, 'json', 'skills', [
        'plugin:demo:shared',
        'beta',
        'plugin:other:shared',
        'alpha',
      ]);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.skills.map((s: { id: string }) => s.id)).toEqual(['beta', 'alpha']);
    });

    it('rejects non-permutation ids', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(
        filePath,
        JSON.stringify({
          skills: [
            { id: 'a', type: 'inline' },
            { id: 'b', type: 'inline' },
          ],
          servers: [],
          tools: [],
        }),
      );

      expect(
        reorderCapabilityEntries(filePath, 'json', 'skills', ['a']),
      ).rejects.toThrow(/exactly once/);
      expect(
        reorderCapabilityEntries(filePath, 'json', 'skills', ['a', 'missing']),
      ).rejects.toThrow(/exactly once/);
    });
  });

  describe('upsertAgents', () => {
    it('writes agents and preserves YAML comments', async () => {
      const filePath = join(tempDir, 'capabilities.yaml');
      await Bun.write(
        filePath,
        [
          '# project capabilities',
          'skills: []',
          'servers: []',
          'tools: []',
          '',
        ].join('\n'),
      );

      await upsertAgents(filePath, 'yaml', {
        base: { type: 'local', path: './docs/AGENTS-base.md' },
        additional: [{ id: 'team', type: 'inline', content: '## Team' }],
      });

      const content = await Bun.file(filePath).text();
      expect(content).toContain('# project capabilities');
      const parsed = await parseCapabilitiesFile(filePath, 'yaml');
      expect(parsed.agents?.base?.type).toBe('local');
      expect(parsed.agents?.base?.path).toBe('./docs/AGENTS-base.md');
      expect(parsed.agents?.additional).toEqual([
        { id: 'team', type: 'inline', content: '## Team' },
      ]);
    });

    it('removes agents when null', async () => {
      const filePath = join(tempDir, 'capabilities.json');
      await Bun.write(
        filePath,
        JSON.stringify({
          skills: [],
          agents: { additional: [{ id: 'x', type: 'inline', content: 'hi' }] },
        }),
      );

      await upsertAgents(filePath, 'json', null);
      const parsed = await parseCapabilitiesFile(filePath, 'json');
      expect(parsed.agents).toBeUndefined();
    });
  });
});
