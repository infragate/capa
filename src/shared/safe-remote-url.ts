import { lookup } from "dns/promises";
import { isIP } from "net";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Reject hostnames / IP literals that resolve to loopback, link-local,
 * private, or otherwise non-public destinations (SSRF guard).
 */
export function isBlockedHostnameOrIp(host: string): boolean {
	// A trailing dot names the same host ("metadata.google.internal.").
	const h = host
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (
		h === "localhost" ||
		h.endsWith(".localhost") ||
		h === "::1" ||
		h === "0.0.0.0" ||
		h === "::" ||
		h === "metadata.google.internal"
	) {
		return true;
	}

	const ipVersion = isIP(h);
	if (ipVersion === 4) return isBlockedIpv4(h);
	if (ipVersion === 6) return isBlockedIpv6(h);
	return false;
}

function isBlockedIpv4(ip: string): boolean {
	const parts = ip.split(".").map((p) => Number(p));
	if (
		parts.length !== 4 ||
		parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
	) {
		return true;
	}
	const [a, b] = parts;
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 127) return true; // loopback
	if (a === 0) return true; // "this" network
	if (a === 169 && b === 254) return true; // link-local / cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a >= 224) return true; // multicast / reserved
	return false;
}

function isBlockedIpv6(ip: string): boolean {
	const normalized = ip.toLowerCase();
	if (normalized === "::1" || normalized === "::") return true;
	// Unique local fc00::/7, link-local fe80::/10
	if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
	if (
		normalized.startsWith("fe8") ||
		normalized.startsWith("fe9") ||
		normalized.startsWith("fea") ||
		normalized.startsWith("feb")
	) {
		return true;
	}
	// IPv4-mapped ::ffff:x.x.x.x
	const v4mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (v4mapped) return isBlockedIpv4(v4mapped[1]);
	// WHATWG URL serializes the mapped form as hex (`::ffff:a9fe:a9fe`).
	const v4hex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (v4hex) {
		const hi = parseInt(v4hex[1], 16);
		const lo = parseInt(v4hex[2], 16);
		return isBlockedIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
	}
	return false;
}

/**
 * Names reserved for private or test use: they never resolve on the public
 * internet (RFC 6761, RFC 2606, ICANN `.internal`, RFC 8375 `home.arpa`).
 */
const PRIVATE_USE_SUFFIXES = [
	".test",
	".example",
	".invalid",
	".local",
	".internal",
	".home.arpa",
];

/**
 * True only when `host` is positively private: a private/loopback literal, a
 * private-use name, or a name whose every address is private. A DNS failure
 * is not proof, so it counts as public (the strict side).
 */
export async function isPrivateHost(host: string): Promise<boolean> {
	const h = host
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (isBlockedHostnameOrIp(h)) return true;
	if (isIP(h)) return false;
	if (PRIVATE_USE_SUFFIXES.some((s) => h.endsWith(s))) return true;
	try {
		const records = await lookup(h, { all: true });
		return (
			records.length > 0 &&
			records.every((r) => isBlockedHostnameOrIp(r.address))
		);
	} catch {
		return false;
	}
}

export class RemoteUrlPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RemoteUrlPolicyError";
	}
}

/**
 * Synchronous public-https checks: scheme, credentials, and blocked
 * host / IP literals. Does not perform DNS (safe to use in validators).
 */
export function assertPublicHttpsUrlShape(urlString: string): URL {
	let u: URL;
	try {
		u = new URL(urlString);
	} catch {
		throw new RemoteUrlPolicyError(`Invalid URL: ${urlString}`);
	}
	if (u.protocol !== "https:") {
		throw new RemoteUrlPolicyError(
			`Only https URLs are allowed (got ${u.protocol})`,
		);
	}
	if (u.username || u.password) {
		throw new RemoteUrlPolicyError(
			"URLs with embedded credentials are not allowed",
		);
	}
	if (isBlockedHostnameOrIp(u.hostname)) {
		throw new RemoteUrlPolicyError(`URL host is not allowed: ${u.hostname}`);
	}
	return u;
}

/**
 * Parse `urlString` and ensure it is a public https URL (no credentials).
 * Resolves DNS and rejects private/reserved addresses.
 */
export async function assertPublicHttpsUrl(urlString: string): Promise<URL> {
	const u = assertPublicHttpsUrlShape(urlString);

	// Literal public IPs need no further DNS check.
	if (isIP(u.hostname)) {
		return u;
	}

	try {
		const records = await lookup(u.hostname, { all: true });
		for (const rec of records) {
			if (isBlockedHostnameOrIp(rec.address)) {
				throw new RemoteUrlPolicyError(
					`URL host resolves to a private address (${rec.address})`,
				);
			}
		}
	} catch (err: unknown) {
		if (
			err instanceof Error &&
			/private address|not allowed/i.test(err.message)
		) {
			throw err;
		}
		// DNS failure — treat as unsafe rather than fetching blindly
		throw new RemoteUrlPolicyError(
			`Could not resolve host "${u.hostname}": ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return u;
}

/**
 * Server-side fetch for untrusted remote skill URLs with SSRF guards:
 * public https only, DNS private-IP check, limited redirects, timeout, size cap.
 */
export async function fetchPublicHttpsText(
	urlString: string,
	fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
	let current = await assertPublicHttpsUrl(urlString);

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await fetchImpl(current.toString(), {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			headers: { Accept: "text/plain, text/markdown, */*" },
		});

		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			if (!location) {
				throw new Error(`Redirect without Location from ${current}`);
			}
			const next = new URL(location, current);
			current = await assertPublicHttpsUrl(next.toString());
			continue;
		}

		if (!response.ok) {
			throw new Error(`HTTP ${response.status} fetching ${current}`);
		}

		const lengthHeader = response.headers.get("content-length");
		if (lengthHeader) {
			const len = Number(lengthHeader);
			if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
				throw new Error(`Response too large (${len} bytes)`);
			}
		}

		const buf = await response.arrayBuffer();
		if (buf.byteLength > MAX_BODY_BYTES) {
			throw new Error(`Response too large (${buf.byteLength} bytes)`);
		}
		return new TextDecoder("utf-8").decode(buf);
	}

	throw new Error(`Too many redirects fetching ${urlString}`);
}

/** Read a response body as text, stopping as soon as it passes `maxBytes`. */
export async function readTextCapped(
	response: Response,
	maxBytes: number,
): Promise<string> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		throw new Error(`Response too large (${declared} bytes)`);
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new Error(`Response too large (over ${maxBytes} bytes)`);
		}
		chunks.push(value);
	}
	return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

/**
 * `fetch` that runs `check` on the URL and on every redirect target before
 * sending, so a server can't bounce the request somewhere `check` forbids.
 * 301/302/303 turn a POST into a body-less GET, like browsers do. When the
 * origin changes, only the Accept and Content-Type headers are kept.
 */
export async function fetchCheckingRedirects(
	urlString: string,
	init: RequestInit,
	check: (url: string) => Promise<unknown>,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
	let current = urlString;
	let request: RequestInit = { ...init, redirect: "manual" };
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		await check(current);
		const response = await fetchImpl(current, request);
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) {
			return response;
		}
		const next = new URL(location, current);
		if (next.origin !== new URL(current).origin) {
			// Any other header may hold a secret approved only for the first origin.
			const headers = new Headers();
			for (const name of ["accept", "content-type"]) {
				const value = new Headers(request.headers).get(name);
				if (value) headers.set(name, value);
			}
			request = { ...request, headers };
		}
		current = next.toString();
		const method = (request.method ?? "GET").toUpperCase();
		const keepsMethod = response.status === 307 || response.status === 308;
		if (!keepsMethod && method !== "GET" && method !== "HEAD") {
			const { body: _, ...rest } = request;
			request = { ...rest, method: "GET" };
		}
	}
	throw new Error(`Too many redirects fetching ${urlString}`);
}

/**
 * Check for a URL the operator configured (or one already vetted): it may be
 * private, but a redirect must stay on its origin or go to a public https URL.
 */
export function sameOriginOrPublicHttps(
	urlString: string,
): (url: string) => Promise<unknown> {
	const origin = new URL(urlString).origin;
	return async (url) => {
		if (new URL(url).origin !== origin) await assertPublicHttpsUrl(url);
	};
}
