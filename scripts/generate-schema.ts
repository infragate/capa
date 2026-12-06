#!/usr/bin/env bun
/**
 * Generate schema/capabilities.schema.json and schema/configuration.md from
 * the zod schema capa validates the capabilities file with, so editors get
 * autocomplete and capa.sh gets an option reference. Run after changing
 * src/shared/capabilities.ts (`bun run schema`); a test fails when either drifts.
 */

import { writeFileSync } from 'fs';
import { join } from 'path';
import { buildCapabilitiesJsonSchema } from '../src/shared/capabilities';
import { renderConfigReference } from '../src/shared/config-reference';

const schema = buildCapabilitiesJsonSchema();
const dir = join(import.meta.dir, '..', 'schema');
writeFileSync(join(dir, 'capabilities.schema.json'), `${JSON.stringify(schema, null, 2)}\n`, 'utf-8');
writeFileSync(join(dir, 'configuration.md'), renderConfigReference(schema), 'utf-8');
console.log(`✓ Generated ${dir}/capabilities.schema.json and configuration.md`);
