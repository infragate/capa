/**
 * Walks the capabilities JSON schema field by field. The description coverage
 * test uses it, so "what counts as a field" is defined once.
 */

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
