import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { UnifiedHookEntry } from "../../types/plugin";
import { isPlainObject } from "./types-helpers";

function slugify(s: string): string {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

interface LoadedHooks {
	hooks: Record<string, unknown>;
	/** The file carries Claude Code UI `modules` (e.g. a status band). */
	uiModules: boolean;
}

/** `modules` are UI modules, not command hooks: reported, never installed. */
function fromHooksData(data: Record<string, unknown>): LoadedHooks {
	const uiModules = Array.isArray(data.modules) && data.modules.length > 0;
	if (isPlainObject(data.hooks)) {
		return { hooks: data.hooks as Record<string, unknown>, uiModules };
	}
	const { modules: _modules, ...hooks } = data;
	return { hooks, uiModules };
}

function loadHooksObject(repoRoot: string, raw: unknown): LoadedHooks | null {
	// Inline: { hooks: { Event: [...] } } or bare { Event: [...] }
	if (isPlainObject(raw)) return fromHooksData(raw);
	if (typeof raw === "string") {
		const rel = raw.replace(/^\.\//, "");
		const abs = join(repoRoot, rel);
		if (!existsSync(abs)) return null;
		try {
			const data = JSON.parse(readFileSync(abs, "utf-8"));
			if (isPlainObject(data)) return fromHooksData(data);
		} catch {
			return null;
		}
	}
	return null;
}

function mergeHooksObjects(
	into: Record<string, unknown>,
	part: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...into };
	for (const [key, value] of Object.entries(part)) {
		const existing = out[key];
		if (Array.isArray(existing) && Array.isArray(value)) {
			out[key] = [...existing, ...value];
		} else {
			out[key] = value;
		}
	}
	return out;
}

function parseHookAction(
	event: string,
	action: unknown,
	index: number,
	matcher?: string,
): UnifiedHookEntry | null {
	if (!isPlainObject(action)) return null;
	const typeRaw = action.type;
	const type: "command" | "prompt" =
		typeRaw === "prompt" ? "prompt" : "command";

	const command =
		typeof action.command === "string" ? action.command : undefined;
	// Exec form: `{ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/x.js"] }`.
	const args =
		Array.isArray(action.args) &&
		action.args.length > 0 &&
		action.args.every((a) => typeof a === "string")
			? (action.args as string[])
			: undefined;
	const prompt =
		typeof action.prompt === "string"
			? action.prompt
			: typeof action.text === "string"
				? action.text
				: undefined;

	if (type === "command" && !command) return null;
	if (type === "prompt" && !prompt) return null;

	const name =
		typeof action.name === "string" && action.name.length > 0
			? action.name
			: undefined;
	// Always include index so duplicate `name` values cannot collide on Hook.id.
	const idHint = name
		? `${slugify(name) || "hook"}-${index}`
		: `${slugify(event) || "hook"}-${index}`;

	const timeout =
		typeof action.timeout === "number" && action.timeout > 0
			? action.timeout
			: undefined;
	const failClosed =
		typeof action.failClosed === "boolean"
			? action.failClosed
			: typeof action.fail_closed === "boolean"
				? action.fail_closed
				: undefined;
	const sequential =
		typeof action.sequential === "boolean" ? action.sequential : undefined;

	return {
		idHint,
		event,
		type,
		command,
		...(args && type === "command" ? { args } : {}),
		prompt,
		matcher,
		timeout,
		failClosed,
		sequential,
	};
}

/**
 * Expand one event's matcher groups into UnifiedHookEntry list.
 * Claude shape: Event -> [{ matcher?, hooks: [{ type, command }] }]
 * Cursor may also use Event -> [{ command, ... }] directly.
 */
function expandEventHooks(
	event: string,
	groups: unknown,
): UnifiedHookEntry[] {
	if (!Array.isArray(groups)) return [];
	const out: UnifiedHookEntry[] = [];
	let actionIndex = 0;

	for (const group of groups) {
		if (!isPlainObject(group)) continue;
		const matcher =
			typeof group.matcher === "string"
				? group.matcher
				: typeof group.pattern === "string"
					? group.pattern
					: undefined;

		const nested = group.hooks;
		if (Array.isArray(nested)) {
			for (const action of nested) {
				const entry = parseHookAction(event, action, actionIndex++, matcher);
				if (entry) out.push(entry);
			}
			continue;
		}

		// Flat action on the group itself (Cursor-style)
		const entry = parseHookAction(event, group, actionIndex++, matcher);
		if (entry) out.push(entry);
	}
	return out;
}

/**
 * Parse hooks from the manifest `hooks` field (path or inline object) and/or
 * the default `hooks/hooks.json` when the field is omitted.
 *
 * Cursor manifests typically set `hooks: "./hooks/hooks-cursor.json"`.
 * Claude manifests omit the field and rely on `hooks/hooks.json`.
 * A present but empty field (`hooks: {}`) means "no hooks": no fallback.
 */
export function parseHookEntries(
	repoRoot: string,
	record: Record<string, unknown>,
): UnifiedHookEntry[] {
	return parseHooksField(repoRoot, record).entries;
}

/** `parseHookEntries`, plus whether the hooks files carry UI `modules`. */
export function parseHooksField(
	repoRoot: string,
	record: Record<string, unknown>,
): { entries: UnifiedHookEntry[]; uiModules: boolean } {
	const fromManifest = record.hooks;
	const items =
		fromManifest === undefined || fromManifest === null
			? ["hooks/hooks.json"]
			: Array.isArray(fromManifest)
				? fromManifest
				: [fromManifest];
	const parts = items
		.map((item) => loadHooksObject(repoRoot, item))
		.filter((p): p is LoadedHooks => p !== null);

	let hooksObj: Record<string, unknown> = {};
	for (const part of parts) hooksObj = mergeHooksObjects(hooksObj, part.hooks);

	const entries: UnifiedHookEntry[] = [];
	for (const [event, groups] of Object.entries(hooksObj)) {
		if (event === "description" || event === "version") continue;
		entries.push(...expandEventHooks(event, groups));
	}
	return { entries, uiModules: parts.some((p) => p.uiModules) };
}

export function discoverDefaultHooks(repoRoot: string): UnifiedHookEntry[] {
	return parseHookEntries(repoRoot, {});
}
