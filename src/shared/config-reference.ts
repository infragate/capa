/**
 * Walks the capabilities JSON schema field by field and renders the
 * configuration reference (schema/configuration.md) from it. The description
 * coverage test uses the same walker, so "what counts as a field" is defined
 * once.
 */

import TOML from "@iarna/toml";
import * as yaml from "js-yaml";

export type JsonSchema = Record<string, any>;

export interface SchemaField {
	/** Dotted path: `[]` for array items, `<key>` for map entries. */
	path: string;
	/** The field's schema, null wrapper removed, its doc keywords kept. */
	schema: JsonSchema;
	required: boolean;
	/** For fields of some variants of a discriminated union: `type: mcp`. */
	onlyWhen?: string[];
}

const isNull = (s: unknown) =>
	typeof s === "object" && s !== null && (s as JsonSchema).type === "null";

/** Drop the `| null` capa adds to optional fields, keeping the wrapper's docs. */
export function unwrapNull(schema: JsonSchema): JsonSchema {
	if (!Array.isArray(schema.anyOf) || !schema.anyOf.some(isNull)) return schema;
	const { anyOf, ...docs } = schema;
	const rest = anyOf.filter((s: unknown) => !isNull(s));
	if (rest.length !== 1) return { ...docs, anyOf: rest };
	return { ...unwrapNull(rest[0]), ...docs };
}

/** Branches of a union, nested unions and `| null` flattened out. */
export function unionBranches(schema: JsonSchema): JsonSchema[] {
	const s = unwrapNull(schema);
	const branches = s.anyOf ?? s.oneOf;
	if (!Array.isArray(branches)) return [s];
	return branches.flatMap(unionBranches);
}

/** An object with a single key (`{ file }`, `{ fromEnv }`) reads inline. */
export const isInlineObject = (s: JsonSchema) =>
	s.type === "object" && Object.keys(s.properties ?? {}).length === 1;

/** The variant name when every branch is an object discriminated on `type`. */
function variantOf(branch: JsonSchema): string | undefined {
	const t = branch.properties?.type;
	return t && typeof t.const === "string" ? t.const : undefined;
}

function childFields(
	node: JsonSchema,
	path: string,
	inline: boolean,
): SchemaField[] {
	const s = unwrapNull(node);
	const branches = unionBranches(s);
	if (branches.length > 1) {
		if (branches.every((b) => variantOf(b)))
			return discriminatedFields(branches, path, inline);
		return branches
			.filter((b) => inline || !isInlineObject(b))
			.flatMap((b) => childFields(b, path, inline));
	}
	if (s.type === "array" && s.items)
		return childFields(s.items, `${path}[]`, inline);
	if (s.properties) {
		const required = new Set<string>(s.required ?? []);
		return Object.entries(s.properties as Record<string, JsonSchema>).flatMap(
			([key, prop]) => {
				const fieldPath = path ? `${path}.${key}` : key;
				return [
					{
						path: fieldPath,
						schema: unwrapNull(prop),
						required: required.has(key),
					},
					...childFields(prop, fieldPath, inline),
				];
			},
		);
	}
	const extra = s.additionalProperties;
	if (
		typeof extra === "object" &&
		extra !== null &&
		Object.keys(extra).length > 0
	) {
		return childFields(extra, `${path}.<key>`, inline);
	}
	return [];
}

/** Doc keywords stay on the merged field; the rest says what it accepts. */
const DOC_KEYWORDS = [
	"description",
	"default",
	"examples",
	"deprecated",
	"docs",
];

/**
 * Shared fields once; a field missing from some variants says where it
 * applies. A field whose shape differs by variant (`type` itself) accepts
 * any of them.
 */
function discriminatedFields(
	branches: JsonSchema[],
	path: string,
	inline: boolean,
): SchemaField[] {
	const byPath = new Map<string, SchemaField[]>();
	const variantsByPath = new Map<string, string[]>();
	for (const branch of branches) {
		for (const field of childFields(branch, path, inline)) {
			byPath.set(field.path, [...(byPath.get(field.path) ?? []), field]);
			variantsByPath.set(field.path, [
				...(variantsByPath.get(field.path) ?? []),
				variantOf(branch)!,
			]);
		}
	}
	return [...byPath.entries()].map(([fieldPath, fields]) => {
		const variants = variantsByPath.get(fieldPath)!;
		const field = {
			...fields[0],
			schema: mergeVariantSchemas(fields.map((f) => f.schema)),
		};
		return variants.length === branches.length
			? field
			: { ...field, onlyWhen: variants.map((v) => `type: ${v}`) };
	});
}

function mergeVariantSchemas(schemas: JsonSchema[]): JsonSchema {
	const shapes = new Map<string, JsonSchema>();
	for (const schema of schemas) {
		const shape = Object.fromEntries(
			Object.entries(schema).filter(([key]) => !DOC_KEYWORDS.includes(key)),
		);
		shapes.set(JSON.stringify(shape), shape);
	}
	if (shapes.size === 1) return schemas[0];
	const docs = Object.fromEntries(
		Object.entries(schemas[0]).filter(([key]) => DOC_KEYWORDS.includes(key)),
	);
	return { ...docs, anyOf: [...shapes.values()] };
}

/**
 * Every field in the schema, depth first, in declaration order. Fields of
 * single-key objects (`{ fromEnv }`, `{ file }`) render inline in their
 * parent's type, so they're left out unless `inline` is set.
 */
export function walkSchemaFields(
	schema: JsonSchema,
	{ inline = false }: { inline?: boolean } = {},
): SchemaField[] {
	return childFields(schema, "", inline);
}

// ---------------------------------------------------------------------------
// Reference page
// ---------------------------------------------------------------------------

const SITE = "https://capa.sh";

/** Readable type: `string`, `"a" | "b"`, `string[] | { file: string }`. */
export function typeOf(schema: JsonSchema): string {
	const branches = unionBranches(schema);
	if (branches.length > 1)
		return [...new Set(branches.map(typeOf))].join(" | ");
	const s = branches[0];
	if (Array.isArray(s.enum))
		return s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
	if (s.const !== undefined) return JSON.stringify(s.const);
	if (s.type === "array") {
		const item = s.items ? typeOf(s.items) : "any";
		return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
	}
	if (s.type === "object") {
		if (isInlineObject(s)) {
			const [key, value] = Object.entries(
				s.properties as Record<string, JsonSchema>,
			)[0];
			return `{ ${key}: ${typeOf(value)} }`;
		}
		const extra = s.additionalProperties;
		const hasValues =
			typeof extra === "object" &&
			extra !== null &&
			Object.keys(extra).length > 0;
		if (!s.properties && hasValues) return `{ <key>: ${typeOf(extra)} }`;
		return "object";
	}
	return typeof s.type === "string" ? s.type : "any";
}

/** `servers[].def.cwd` becomes `servers.def.cwd`, a stable anchor. */
export const anchorOf = (path: string) =>
	path.replaceAll("[]", "").replaceAll("<key>", "key");

/** The example value placed at its path, so it reads as a whole file. */
function nest(path: string, value: unknown): Record<string, unknown> {
	const segments = path.split(".");
	let out: unknown = value;
	for (const segment of segments.reverse()) {
		const key = segment.replace("[]", "").replace("<key>", "example");
		out = { [key]: segment.endsWith("[]") ? [out] : out };
	}
	return out as Record<string, unknown>;
}

/** YAML and TOML fences for a field's examples. */
function exampleFences(path: string, examples: unknown[]): string[] {
	const yamlText = examples
		.map((e) =>
			yaml.dump(nest(path, e), { indent: 2, lineWidth: -1 }).trimEnd(),
		)
		.join("\n\n# or\n\n");
	const tomlText = examples
		.map((e) => TOML.stringify(nest(path, e) as TOML.JsonMap).trim())
		.join("\n\n# or\n\n");
	return [
		'```yaml title="capabilities.yaml"',
		yamlText,
		"```",
		"",
		'```toml title="capabilities.toml"',
		tomlText,
		"```",
	];
}

/** "/concepts/tool-exposure/" reads as "Tool exposure". */
function docsLink(docs: string): string {
	const slug = docs.split("/").filter(Boolean).pop() ?? docs;
	const label =
		slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll("-", " ");
	return `[${label}](${SITE}${docs})`;
}

function renderField(field: SchemaField, depth: number): string {
	const s = field.schema;
	const lines = [
		`<a id="${anchorOf(field.path)}"></a>`,
		"",
		`${"#".repeat(depth)} \`${field.path}\``,
		"",
	];
	if (field.onlyWhen) {
		lines.push(
			`Only when ${field.onlyWhen.map((v) => `\`${v}\``).join(" or ")}.`,
			"",
		);
	}
	lines.push(`- Type: \`${typeOf(s)}\``);
	if (s.default !== undefined)
		lines.push(`- Default: \`${JSON.stringify(s.default)}\``);
	if (field.required) lines.push("- Required: yes");
	if (s.deprecated) lines.push("- Deprecated");
	lines.push("", s.description ?? "", "");
	if (Array.isArray(s.examples) && s.examples.length > 0) {
		lines.push(...exampleFences(field.path, s.examples), "");
	}
	if (typeof s.docs === "string")
		lines.push(`See also: ${docsLink(s.docs)}`, "");
	return lines.join("\n");
}

function intro(schemaUrl: string): string {
	return `<!-- Generated by scripts/generate-schema.ts from the zod schema in src/shared/capabilities.ts. Edit the descriptions there and run \`bun run schema\`; don't edit this file by hand. -->

Every option in the capa capabilities file, generated from the schema capa validates it with.

capa looks for its configuration in the project root (\`capabilities.toml\`, \`capabilities.yaml\` or \`capabilities.json\`), then in \`.config/\` (same names), then in \`.config/capa/\` (\`config.toml\`, \`config.yaml\` or \`config.json\`). Within a folder it prefers TOML, then YAML, then JSON.

Point your editor at the JSON schema to get autocomplete, validation and these descriptions on hover. \`capa init\` writes this line for you.

\`\`\`yaml title="capabilities.yaml"
# yaml-language-server: $schema=${schemaUrl}
\`\`\`

\`\`\`toml title="capabilities.toml"
#:schema ${schemaUrl}
\`\`\`

\`\`\`json title="capabilities.json"
{ "$schema": "${schemaUrl}" }
\`\`\`

In the paths below, \`[]\` marks an item of a list and \`<key>\` a name you choose. Examples show YAML and TOML; JSON has the same shape as YAML. Each example shows only its own field, in place: a real entry also needs its other required fields, such as \`id\` and \`type\`.
`;
}

/** The whole reference page, as plain Markdown. */
export function renderConfigReference(schema: JsonSchema): string {
	const parts = [intro(String(schema.$id ?? ""))];
	for (const field of walkSchemaFields(schema)) {
		const topLevel = !field.path.includes(".") && !field.path.includes("[]");
		parts.push(renderField(field, topLevel ? 2 : 3));
	}
	return `${parts.join("\n").trimEnd()}\n`;
}
