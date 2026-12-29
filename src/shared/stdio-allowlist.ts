import { createHash } from "crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { MCPServer, MCPServerDefinition } from "../types/capabilities";
import { getCapaDir } from "./config";
import { isSecretValueObject, secretValueMapForFingerprint } from "./secret-value";
import { hasUnresolvedVariables } from "./variable-resolver";

function sortedEnv(
	env: Record<string, string> | undefined,
): Record<string, string> | null {
	if (!env) return null;
	return Object.fromEntries(
		Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
	);
}

/**
 * Stable fingerprint of a stdio MCP launch (cmd/args/cwd/env).
 * Env uses a non-secret representation (SecretValue pointers / `${Var}`
 * placeholders stay as authored; never resolved values). The stored allowlist
 * entry is a SHA-256 of that payload so secrets never land on disk in cleartext.
 */
export function stdioLaunchFingerprint(def: MCPServerDefinition): string {
	const payload = JSON.stringify({
		cmd: def.cmd ?? null,
		args: def.args ?? null,
		cwd: def.cwd ?? null,
		env: sortedEnv(secretValueMapForFingerprint(def.env)),
		// Only remote servers carry these; leaving them out otherwise keeps
		// fingerprints recorded for stdio servers valid.
		...(def.url ? { url: def.url } : {}),
		...(def.headers
			? { headers: sortedEnv(secretValueMapForFingerprint(def.headers)) }
			: {}),
	});
	// Launch-config fingerprint for the local stdio allowlist — not password
	// storage or verification. Fast SHA-256 is appropriate here.
	// codeql[js/insufficient-password-hash]
	return createHash("sha256").update(payload).digest("hex");
}

function allowlistFile(projectId: string): string {
	return join(getCapaDir(), "stdio-allowlist", `${projectId}.json`);
}

function readFingerprints(projectId: string): Set<string> {
	try {
		const parsed = JSON.parse(readFileSync(allowlistFile(projectId), "utf8")) as {
			fingerprints?: unknown;
		};
		return new Set(
			Array.isArray(parsed.fingerprints)
				? parsed.fingerprints.filter((v): v is string => typeof v === "string")
				: [],
		);
	} catch {
		return new Set();
	}
}

function hasSecretSource(def: MCPServerDefinition): boolean {
	return [def.env, def.headers].some((record) =>
		Object.values(record ?? {}).some(isSecretValueObject),
	);
}

/** A remote (url, no cmd) server that gets saved `${Var}` values, in its url or a header. */
function sendsVariables(def: MCPServerDefinition): boolean {
	return !def.cmd && Boolean(def.url) && hasUnresolvedVariables([def.url, def.headers]);
}

/**
 * True when connecting runs a local command or uses a local secret: a stdio
 * command, a `fromCommand` / `fromFile` / `fromEnv` source, or a saved
 * `${Var}` sent to a remote server.
 */
export function needsLaunchApproval(def: MCPServerDefinition): boolean {
	return Boolean(def.cmd) || hasSecretSource(def) || sendsVariables(def);
}

/**
 * A server that runs or reads something local (see needsLaunchApproval) must be
 * recorded by the CLI after the user confirms it (`capa install`, `capa init`)
 * before the server process connects to it. The server never records one
 * itself, so a capabilities file changed on disk (git pull, checkout) can't
 * run new commands or send local secrets unconfirmed. Callers must pass the authored (unresolved)
 * definition so fingerprints stay stable across secret rotation.
 */
export function isStdioTrusted(
	projectId: string,
	def: MCPServerDefinition,
): boolean {
	if (!needsLaunchApproval(def)) return true;
	return readFingerprints(projectId).has(stdioLaunchFingerprint(def));
}

export function trustStdioServers(
	projectId: string,
	servers: MCPServer[],
): void {
	const fingerprints = readFingerprints(projectId);
	for (const server of servers) {
		if (server.def && needsLaunchApproval(server.def)) {
			fingerprints.add(stdioLaunchFingerprint(server.def));
		}
	}
	const dir = join(getCapaDir(), "stdio-allowlist");
	mkdirSync(dir, { recursive: true });
	const path = allowlistFile(projectId);
	writeFileSync(path, JSON.stringify({ fingerprints: [...fingerprints] }), {
		mode: 0o600,
	});
	try {
		chmodSync(path, 0o600);
	} catch {
		// best-effort on platforms that don't support chmod
	}
}
