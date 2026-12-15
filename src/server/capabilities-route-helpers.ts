import { readFileSync, writeFileSync } from "fs";
import type { CapaDatabase } from "../db/database";
import type { ArrayCapabilitySection } from "../shared/capabilities";
import { parseCapabilitiesFile, parseCapabilitiesText } from "../shared/capabilities";
import {
	collectExecutableSurface,
	type ExecutableSurface,
	fingerprintExecutableSurface,
	formatExecutableSurface,
	readConfirmedFingerprint,
	writeConfirmedFingerprint,
} from "../shared/executable-surface";
import { detectCapabilitiesFile } from "../shared/paths";
import type { RegistryManager } from "../shared/registries/manager";
import type { Capabilities, CapabilitiesFormat } from "../types/capabilities";
import { clientErrorMessage } from "./http-error";

const JSON_HEADERS = { "Content-Type": "application/json" };

export const ARRAY_SECTIONS = new Set<ArrayCapabilitySection>([
	"skills",
	"servers",
	"tools",
	"plugins",
	"subagents",
	"rules",
	"hooks",
]);

export function jsonError(message: string, status: number): Response {
	// Keep responses single-line so exception stacks never leak via message text.
	const safe = message.split("\n", 1)[0]?.slice(0, 500) || "Request failed";
	return new Response(JSON.stringify({ error: safe }), {
		status,
		headers: JSON_HEADERS,
	});
}

export function jsonOk(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export type ConfigureAfterWrite = (
	projectId: string,
	capabilities: Capabilities,
) => Promise<Record<string, unknown>>;

/** Update session cache after reorder without OAuth/tool validation. */
export type RefreshAfterReorder = (
	projectId: string,
	capabilities: Capabilities,
) => Promise<Record<string, unknown>>;

export interface CapabilitiesRouteDeps {
	db: CapaDatabase;
	registryManager: RegistryManager;
	configure: ConfigureAfterWrite;
	/** Light path used by reorder — skips MCP validation / OAuth probes. */
	refreshCapabilities?: RefreshAfterReorder;
	/** Called around capa-owned file writes so the disk watcher can ignore them. */
	markSelfWrite?: (projectId: string) => void;
	/** Notify live UI clients after a successful write+configure. */
	notifyChanged?: (projectId: string) => void;
	/** Apply the saved file to the project (like `capa install`); returns the apply id. */
	scheduleApply?: (projectId: string) => string;
	/**
	 * Set by the dispatcher for writes: the file before the write, and the
	 * executable-surface fingerprint the user confirmed for this request.
	 */
	surfaceGuard?: { before: string; confirm: string | null };
}

/** Header carrying the executable-surface fingerprint the user confirmed in the UI. */
export const CONFIRM_SURFACE_HEADER = "x-capa-confirm-surface";

function surfaceEntries(surface: ExecutableSurface): Set<string> {
	const out = new Set<string>();
	for (const [kind, items] of Object.entries(surface)) {
		for (const item of items as unknown[]) out.add(`${kind}:${JSON.stringify(item)}`);
	}
	return out;
}

/**
 * Decide whether a save may run commands the user hasn't confirmed (D4): the
 * same executable-surface check `capa install` prompts for. A save that only
 * removes things from an already confirmed surface, or leaves nothing to run,
 * is recorded without asking. Returns what to show the user, or null.
 */
export async function checkExecutableSurface(
	projectId: string,
	next: Capabilities,
	guard: { before: string; confirm: string | null },
	format: CapabilitiesFormat,
): Promise<{ fingerprint: string; surface: string } | null> {
	const surface = collectExecutableSurface(next);
	const fingerprint = fingerprintExecutableSurface(surface);
	const entries = surfaceEntries(surface);
	// Nothing to run: nothing to confirm.
	if (entries.size === 0) return null;
	const confirmed = readConfirmedFingerprint(projectId);
	if (confirmed === fingerprint) return null;

	let noNewEntries = false;
	if (confirmed) {
		try {
			const before = collectExecutableSurface(
				parseCapabilitiesText(guard.before, format),
			);
			if (fingerprintExecutableSurface(before) === confirmed) {
				const known = surfaceEntries(before);
				noNewEntries = [...entries].every((e) => known.has(e));
			}
		} catch {
			// An unparsable previous file confirms nothing.
		}
	}
	if (noNewEntries || guard.confirm === fingerprint) {
		writeConfirmedFingerprint(projectId, fingerprint);
		return null;
	}
	return { fingerprint, surface: formatExecutableSurface(surface) };
}

export async function resolveCapabilitiesFile(projectPath: string): Promise<{
	path: string;
	format: CapabilitiesFormat;
} | null> {
	return detectCapabilitiesFile(projectPath);
}

/**
 * Drop the project's absolute directory from an error message (e.g. a read
 * error naming the file), so a client only ever sees `capabilities.yaml`.
 */
export function redactProjectPath(message: string, projectPath: string): string {
	let out = message;
	for (const dir of new Set([projectPath, projectPath.replaceAll("\\", "/")])) {
		out = out
			.split(`${dir}\\`)
			.join("")
			.split(`${dir}/`)
			.join("")
			.split(dir)
			.join(".");
	}
	return out;
}

export async function loadProjectFile(
	db: CapaDatabase,
	projectId: string,
): Promise<
	| {
			ok: true;
			projectPath: string;
			path: string;
			format: CapabilitiesFormat;
			caps: Capabilities;
	  }
	| { ok: false; response: Response }
> {
	const project = db.getProject(projectId);
	if (!project) {
		return { ok: false, response: jsonError("Project not found", 404) };
	}
	let file: Awaited<ReturnType<typeof resolveCapabilitiesFile>>;
	let caps: Capabilities;
	try {
		file = await resolveCapabilitiesFile(project.path);
		if (!file) {
			return {
				ok: false,
				response: jsonError(
					"No capabilities file found in project (capabilities.toml|.yaml|.json, or under .config/)",
					404,
				),
			};
		}
		caps = await parseCapabilitiesFile(file.path, file.format);
	} catch (err) {
		return {
			ok: false,
			response: jsonError(
				redactProjectPath(
					clientErrorMessage(err, "Invalid capabilities file"),
					project.path,
				),
				400,
			),
		};
	}
	return {
		ok: true,
		projectPath: project.path,
		path: file.path,
		format: file.format,
		caps,
	};
}

export async function afterWrite(
	deps: CapabilitiesRouteDeps,
	projectId: string,
	path: string,
	format: CapabilitiesFormat,
): Promise<Response> {
	deps.markSelfWrite?.(projectId);
	const caps = await parseCapabilitiesFile(path, format);
	if (deps.surfaceGuard) {
		const unconfirmed = await checkExecutableSurface(
			projectId,
			caps,
			deps.surfaceGuard,
			format,
		);
		if (unconfirmed) {
			// Put the file back: nothing new runs until the user confirms.
			deps.markSelfWrite?.(projectId);
			writeFileSync(path, deps.surfaceGuard.before);
			return jsonOk(
				{
					error: "This change runs new commands. Confirm to save it.",
					needsConfirmation: true,
					...unconfirmed,
				},
				409,
			);
		}
	}
	const apply = deps.refreshCapabilities ?? deps.configure;
	const configureResult = await apply(projectId, caps);
	const applyId = deps.scheduleApply?.(projectId);
	deps.notifyChanged?.(projectId);
	return jsonOk({
		success: true,
		...configureResult,
		...(applyId ? { applyId } : {}),
	});
}

/**
 * After reordering a section: refresh the in-memory capabilities cache only.
 * Full configure (OAuth detection + validating every tool against MCP servers)
 * is unnecessary for order changes and can stall or drop the HTTP response on
 * large projects.
 */
export async function afterReorderWrite(
	deps: CapabilitiesRouteDeps,
	projectId: string,
	path: string,
	format: CapabilitiesFormat,
): Promise<Response> {
	deps.markSelfWrite?.(projectId);
	const caps = await parseCapabilitiesFile(path, format);
	const refresh = deps.refreshCapabilities ?? deps.configure;
	const result = await refresh(projectId, caps);
	// Order matters for rules and agent instructions.
	const applyId = deps.scheduleApply?.(projectId);
	// Do not broadcast capabilities-changed — that invalidates server-tools for
	// every client and stampedes MCP list_tools. The mutating UI already applied
	// an optimistic reorder and will refetch the project document.
	return jsonOk({
		success: true,
		...result,
		...(applyId ? { applyId } : {}),
	});
}

export function entryId(entry: Record<string, unknown>): string | undefined {
	return typeof entry.id === "string" ? entry.id : undefined;
}

export function findById(
	caps: Capabilities,
	section: ArrayCapabilitySection,
	id: string,
): unknown {
	const list = (caps as unknown as Record<string, unknown>)[section];
	if (!Array.isArray(list)) return undefined;
	return list.find((item) => asObj(item)?.id === id);
}

export function asObj(value: unknown): Record<string, unknown> | null {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

export function isPluginSourced(entry: unknown): boolean {
	const obj = asObj(entry);
	return !!obj?.sourcePlugin;
}

export function isArrayCapabilitySection(
	value: string,
): value is ArrayCapabilitySection {
	return ARRAY_SECTIONS.has(value as ArrayCapabilitySection);
}

/** The project's capabilities file text, or null when there's none to read. */
export async function snapshotCapabilitiesFile(
	db: CapaDatabase,
	projectId: string,
): Promise<string | null> {
	const project = db.getProject(projectId);
	if (!project) return null;
	const file = await detectCapabilitiesFile(project.path);
	if (!file) return null;
	try {
		return readFileSync(file.path, "utf8");
	} catch {
		return null;
	}
}
