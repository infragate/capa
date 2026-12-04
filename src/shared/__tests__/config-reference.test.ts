import { describe, expect, it } from 'bun:test';
import TOML from '@iarna/toml';
import * as yaml from 'js-yaml';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { buildCapabilitiesJsonSchema } from '../capabilities';
import {
  anchorOf,
  renderConfigReference,
  typeOf,
  walkSchemaFields,
  type JsonSchema,
} from '../config-reference';

const orNull = (s: JsonSchema) => ({ anyOf: [s, { type: 'null' }] });

describe('config reference', () => {
  const schema = buildCapabilitiesJsonSchema();
  const page = renderConfigReference(schema);

  it('keeps schema/configuration.md in sync (run `bun run schema`)', async () => {
    const committed = await readFile(join(import.meta.dir, '../../../schema/configuration.md'), 'utf-8');
    expect(committed).toBe(page);
  });

  it('gives every field exactly one heading and one unique anchor', () => {
    const fields = walkSchemaFields(schema);
    for (const { path } of fields) {
      const headings = page.split('\n').filter((l) => /^#{2,3} /.test(l) && l.endsWith(` \`${path}\``));
      expect(headings).toHaveLength(1);
    }
    const anchors = fields.map((f) => anchorOf(f.path));
    expect(new Set(anchors).size).toBe(anchors.length);
    for (const a of anchors) expect(page).toContain(`<a id="${a}"></a>`);
  });

  it('renders each YAML and TOML example to the same value', () => {
    const body = page.slice(page.indexOf('<a id='));
    const fences = (lang: string) =>
      [...body.matchAll(new RegExp('```' + lang + ' title="[^"]+"\\n([\\s\\S]*?)\\n```', 'g'))].flatMap(
        (m) => m[1].split('\n\n# or\n\n'),
      );
    const yamlExamples = fences('yaml');
    const tomlExamples = fences('toml');
    expect(yamlExamples.length).toBeGreaterThan(10);
    expect(tomlExamples).toHaveLength(yamlExamples.length);
    yamlExamples.forEach((y, i) => {
      expect(TOML.parse(tomlExamples[i])).toEqual(yaml.load(y) as any);
    });
  });

  it('walks arrays, maps and discriminated unions into readable paths', () => {
    const variant = (type: string, extra: string) => ({
      type: 'object',
      properties: {
        type: { type: 'string', const: type, description: 't' },
        [extra]: { type: 'string', description: extra },
      },
      required: ['type'],
    });
    const fixture = {
      type: 'object',
      properties: {
        list: orNull({
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        }),
        map: {
          type: 'object',
          additionalProperties: orNull({
            type: 'object',
            properties: { as: { type: 'string' }, mode: { type: 'string', enum: ['a', 'b'] } },
          }),
        },
        tool: { type: 'array', items: { oneOf: [variant('mcp', 'server'), variant('command', 'run')] } },
        loose: { type: 'array', items: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} } },
      },
    };
    const fields = walkSchemaFields(fixture);
    expect(fields.map((f) => [f.path, f.required, f.onlyWhen])).toEqual([
      ['list', false, undefined],
      ['list[].id', true, undefined],
      ['map', false, undefined],
      ['map.<key>.as', false, undefined],
      ['map.<key>.mode', false, undefined],
      ['tool', false, undefined],
      ['tool[].type', true, undefined],
      ['tool[].server', false, ['type: mcp']],
      ['tool[].run', false, ['type: command']],
      ['loose', false, undefined],
    ]);
  });

  it('writes types the way people read them', () => {
    const secret = {
      anyOf: [
        { type: 'string' },
        { type: 'object', properties: { fromEnv: { type: 'string' } }, required: ['fromEnv'] },
        { type: 'object', properties: { fromFile: { type: 'string' } }, required: ['fromFile'] },
      ],
    };
    expect(typeOf(orNull({ type: 'string', enum: ['warn', 'stop'] }))).toBe('"warn" | "stop"');
    expect(typeOf({ type: 'object', additionalProperties: orNull(orNull(secret)) })).toBe(
      '{ <key>: string | { fromEnv: string } | { fromFile: string } }',
    );
    expect(typeOf({ anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'object', properties: { file: { type: 'string' } } }] })).toBe(
      'string[] | { file: string }',
    );
    expect(typeOf({ type: 'array', items: { type: 'object', additionalProperties: {} } })).toBe('object[]');
    expect(typeOf({})).toBe('any');
    // Single-key object branches render inline and get no entries of their own.
    expect(walkSchemaFields({ type: 'object', properties: { v: secret } }).map((f) => f.path)).toEqual(['v']);
  });

  it('links a field to its guide and marks variant-only fields', () => {
    expect(page).toContain('See also: [Tool exposure](https://capa.sh/concepts/tool-exposure/)');
    expect(page).toContain('### `tools[].def.server`\n\nOnly when `type: mcp`.');
    expect(page).toContain('- Default: `"expose-all"`');
    expect(page).toContain('### `tools[].type`\n\n- Type: `"mcp" | "command"`');
  });
});
