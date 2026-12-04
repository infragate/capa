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

function childFields(node: JsonSchema, path: string): SchemaField[] {
	const s = unwrapNull(node);
	const branches = unionBranches(s);
	if (branches.length > 1) {
		if (branches.every((b) => variantOf(b)))
			return discriminatedFields(branches, path);
		return branches
			.filter((b) => !isInlineObject(b))
			.flatMap((b) => childFields(b, path));
	}
	if (s.type === "array" && s.items) return childFields(s.items, `${path}[]`);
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
					...childFields(prop, fieldPath),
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
		return childFields(extra, `${path}.<key>`);
	}
	return [];
}

/** Shared fields once; a field missing from some variants says where it applies. */
function discriminatedFields(
	branches: JsonSchema[],
	path: string,
): SchemaField[] {
	const byPath = new Map<string, SchemaField>();
	const variantsByPath = new Map<string, string[]>();
	for (const branch of branches) {
		for (const field of childFields(branch, path)) {
			if (!byPath.has(field.path)) byPath.set(field.path, field);
			variantsByPath.set(field.path, [
				...(variantsByPath.get(field.path) ?? []),
				variantOf(branch)!,
			]);
		}
	}
	return [...byPath.values()].map((field) => {
		const variants = variantsByPath.get(field.path)!;
		return variants.length === branches.length
			? field
			: { ...field, onlyWhen: variants.map((v) => `type: ${v}`) };
	});
}

/** Every field in the schema, depth first, in declaration order. */
export function walkSchemaFields(schema: JsonSchema): SchemaField[] {
	return childFields(schema, "");
}
