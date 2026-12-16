import { logger } from "../shared/logger";
import {
	RemoteUrlPolicyError,
	assertPublicHttpsUrl,
	fetchCheckingRedirects,
	isPrivateHost,
	sameOriginOrPublicHttps,
} from "../shared/safe-remote-url";
import { shouldSkipTlsVerify } from "../shared/tls-skip-verify";
import type {
	OAuth2Config,
	OAuth2Metadata,
	ProtectedResourceMetadata,
} from "../types/oauth";

/** Timeout for outbound HTTP requests made during OAuth2 detection (ms). */
const OAUTH_DETECT_TIMEOUT_MS = 10_000;

function tlsFetchOptions(tlsSkipVerify?: boolean): object {
	return tlsSkipVerify ? { tls: { rejectUnauthorized: false } } : {};
}

type UrlCheck = (url: string) => Promise<unknown>;

/**
 * Check for URLs an MCP server hands us during discovery (metadata, token and
 * registration endpoints). They must be public https, so a hostile server
 * can't point capa at loopback, the LAN or cloud metadata. Only a server that
 * is itself private (localhost, intranet) may keep its discovery there; a
 * public host over plain http, or one DNS can't resolve, gets the strict check.
 */
export async function discoveryUrlCheck(serverUrl: string): Promise<UrlCheck> {
	if (!(await isPrivateHost(new URL(serverUrl).hostname))) {
		return assertPublicHttpsUrl;
	}
	return async (url) => {
		if (!/^https?:$/.test(new URL(url).protocol)) {
			throw new RemoteUrlPolicyError(`Only http(s) URLs are allowed: ${url}`);
		}
	};
}

/**
 * Fetch protected resource metadata (RFC 9728)
 * Default path: /.well-known/oauth-protected-resource
 */
export async function fetchProtectedResourceMetadata(
	url: string,
	tlsSkipVerify?: boolean,
	check: UrlCheck = sameOriginOrPublicHttps(url),
): Promise<ProtectedResourceMetadata | null> {
	try {
		const response = await fetchCheckingRedirects(
			url,
			{
				signal: AbortSignal.timeout(OAUTH_DETECT_TIMEOUT_MS),
				...tlsFetchOptions(tlsSkipVerify),
			} as RequestInit,
			check,
		);
		if (!response.ok) {
			return null;
		}
		return await response.json();
	} catch (error) {
		return null;
	}
}

/**
 * Build the RFC 8414 authorization-server metadata URL for an issuer.
 * Path-based issuers (e.g. Keycloak `/realms/{realm}`) must insert
 * `/.well-known/oauth-authorization-server` between host and path — not at origin root.
 */
export function buildOAuthAuthorizationServerMetadataUrl(
	authServerUrl: string,
): string {
	const issuer = new URL(authServerUrl);
	const path = issuer.pathname.replace(/\/$/, "");
	if (!path || path === "/") {
		return `${issuer.origin}/.well-known/oauth-authorization-server`;
	}
	return `${issuer.origin}/.well-known/oauth-authorization-server${path}`;
}

/**
 * Fetch authorization server metadata (RFC 8414)
 * Path: /.well-known/oauth-authorization-server
 */
export async function fetchAuthServerMetadata(
	authServerUrl: string,
	tlsSkipVerify?: boolean,
	log = logger.child("OAuth2Discovery"),
	check?: UrlCheck,
): Promise<OAuth2Metadata | null> {
	try {
		const wellKnownUrl = buildOAuthAuthorizationServerMetadataUrl(authServerUrl);

		log.debug(`Fetching OAuth metadata from: ${wellKnownUrl}`);
		const response = await fetchCheckingRedirects(
			wellKnownUrl,
			{
				signal: AbortSignal.timeout(OAUTH_DETECT_TIMEOUT_MS),
				...tlsFetchOptions(tlsSkipVerify),
			} as RequestInit,
			check ?? sameOriginOrPublicHttps(wellKnownUrl),
		);
		if (!response.ok) {
			log.warn(`OAuth metadata fetch failed: ${response.status}`);
			return null;
		}
		const metadata = await response.json();
		log.debug("OAuth metadata fetched");
		log.debug(`Authorization: ${metadata.authorization_endpoint}`);
		log.debug(`Token: ${metadata.token_endpoint}`);
		return metadata;
	} catch (error: any) {
		log.debug(`OAuth metadata fetch error: ${error.message}`);
		return null;
	}
}

/**
 * Why this auth-server metadata cannot drive an authorization_code flow,
 * or null when it is usable. A 200 response is not enough: gateways and
 * proxies answer `{}` or omit endpoints, which must not suppress fallbacks.
 */
export function authServerMetadataRejection(
	metadata: OAuth2Metadata,
): string | null {
	const isHttpUrl = (value?: string) =>
		!!value && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);
	if (!isHttpUrl(metadata.authorization_endpoint)) {
		return "Auth server metadata has no usable authorization_endpoint";
	}
	if (!isHttpUrl(metadata.token_endpoint)) {
		return "Auth server metadata has no usable token_endpoint";
	}
	const grantTypes = metadata.grant_types_supported;
	if (Array.isArray(grantTypes) && !grantTypes.includes("authorization_code")) {
		return "Auth server does not support authorization_code grant";
	}
	const responseTypes = metadata.response_types_supported;
	if (Array.isArray(responseTypes) && !responseTypes.includes("code")) {
		return "Auth server does not support response_type=code";
	}
	return null;
}

/** Scopes commonly listed by Keycloak but not valid for user-facing authorization_code + DCR clients. */
export const BLOCKED_OAUTH_SCOPES = new Set([
	"service_account",
	"roles",
	"web-origins",
]);

/** Remove invalid scopes from a persisted or user-supplied scope string. */
export function sanitizeOAuthScope(scope: string): string {
	return scope
		.split(/\s+/)
		.filter((part) => part.length > 0 && !BLOCKED_OAUTH_SCOPES.has(part))
		.join(" ");
}

/** Prefer resource-advertised scopes; auth-server catalogs often list realm-wide scopes DCR clients cannot request. */
export function resolveOAuthScope(options: {
	resourceMetadata?: ProtectedResourceMetadata | null;
	wwwAuthenticateScope?: string | null;
	authServerScopes?: string[] | null;
}): string | undefined {
	if (options.resourceMetadata?.scopes_supported?.length) {
		return options.resourceMetadata.scopes_supported.join(" ");
	}
	if (options.wwwAuthenticateScope?.trim()) {
		return options.wwwAuthenticateScope.trim();
	}
	if (options.authServerScopes?.length) {
		const filtered = options.authServerScopes.filter(
			(s) => !BLOCKED_OAUTH_SCOPES.has(s),
		);
		if (filtered.length > 0) {
			return filtered.join(" ");
		}
	}
	return undefined;
}

/**
 * Probe outcome for whether an MCP server requires OAuth2.
 *
 * - REQUIRED: clear 401 + discoverable auth-server metadata
 * - NOT_REQUIRED: unauthenticated MCP initialize succeeded (2xx)
 * - INCONCLUSIVE: network/timeout/non-2xx-except-401/401-without-metadata/
 *   unsupported grant — callers must not treat this as "OAuth went away"
 *   or delete stored tokens
 */
export const OAuth2DetectionStatus = {
	REQUIRED: "required",
	NOT_REQUIRED: "not_required",
	INCONCLUSIVE: "inconclusive",
} as const;

export type OAuth2DetectionStatus =
	(typeof OAuth2DetectionStatus)[keyof typeof OAuth2DetectionStatus];

export type OAuth2DetectionResult =
	| { status: typeof OAuth2DetectionStatus.REQUIRED; config: OAuth2Config }
	| { status: typeof OAuth2DetectionStatus.NOT_REQUIRED }
	| { status: typeof OAuth2DetectionStatus.INCONCLUSIVE; reason: string };

/**
 * Detect if an MCP server requires OAuth2 authentication.
 * Per MCP spec: Make unauthenticated request, check for 401 + WWW-Authenticate header.
 */
export async function detectOAuth2Requirement(
	serverUrl: string,
	options?: { tlsSkipVerify?: boolean },
	log = logger.child("OAuth2Discovery"),
): Promise<OAuth2DetectionResult> {
	const tlsSkipVerify = shouldSkipTlsVerify(
		!!options?.tlsSkipVerify,
		`OAuth2 detection (${serverUrl})`,
	);
	try {
		log.info(`Detecting OAuth2 requirement for: ${serverUrl}`);

		const check = await discoveryUrlCheck(serverUrl);
		const response = await fetchCheckingRedirects(serverUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "capa-oauth-detection", version: "1.0.0" },
				},
			}),
			signal: AbortSignal.timeout(OAUTH_DETECT_TIMEOUT_MS),
			...tlsFetchOptions(tlsSkipVerify),
		} as RequestInit, async (url: string) => {
			// Same origin is the server itself; elsewhere follows the discovery policy
			// (any http(s) for a private server, public https otherwise).
			if (new URL(url).origin !== new URL(serverUrl).origin) await check(url);
		});

		// Only a successful unauthenticated initialize proves OAuth is absent.
		// 401 continues discovery. Other 4xx/3xx/5xx are protocol, gateway, or
		// auth-adjacent failures and must not erase stored OAuth configuration.
		if (response.status !== 401) {
			if (response.ok) {
				log.debug(`No OAuth2 required (status: ${response.status})`);
				return { status: OAuth2DetectionStatus.NOT_REQUIRED };
			}
			const reason = `MCP probe returned ${response.status}`;
			log.warn(reason);
			return { status: OAuth2DetectionStatus.INCONCLUSIVE, reason };
		}

		const serverUrlObj = new URL(serverUrl);
		const baseUrl = `${serverUrlObj.protocol}//${serverUrlObj.host}`;

		const wwwAuthenticate = response.headers.get("WWW-Authenticate");
		let authMetadata: OAuth2Metadata | null = null;
		let resourceMetadata: ProtectedResourceMetadata | null = null;
		let wwwAuthenticateScope: string | undefined;

		if (wwwAuthenticate) {
			log.debug(`WWW-Authenticate: ${wwwAuthenticate}`);

			const scopeMatch = wwwAuthenticate.match(/\bscope="([^"]+)"/);
			if (scopeMatch) {
				wwwAuthenticateScope = scopeMatch[1];
				log.debug(`Resource scope hint: ${wwwAuthenticateScope}`);
			}

			let resourceMetadataUrl: string | null = null;
			const resourceMetadataMatch = wwwAuthenticate.match(
				/resource_metadata="([^"]+)"/,
			);

			if (resourceMetadataMatch) {
				resourceMetadataUrl = resourceMetadataMatch[1];
				log.debug(`Resource metadata URL: ${resourceMetadataUrl}`);
				resourceMetadata = await fetchProtectedResourceMetadata(
					resourceMetadataUrl,
					tlsSkipVerify,
					check,
				);
			}
			if (!resourceMetadata) {
				// Path-aware PRM first (RFC 9728 + MCP SDK), then origin root.
				const path = serverUrlObj.pathname.replace(/\/$/, "");
				if (path && path !== "/") {
					resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource${path}`;
					log.debug(`Trying path-aware PRM: ${resourceMetadataUrl}`);
					resourceMetadata = await fetchProtectedResourceMetadata(
						resourceMetadataUrl,
						tlsSkipVerify,
						check,
					);
				}
				if (!resourceMetadata) {
					resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
					log.debug(`Trying origin PRM: ${resourceMetadataUrl}`);
					resourceMetadata = await fetchProtectedResourceMetadata(
						resourceMetadataUrl,
						tlsSkipVerify,
						check,
					);
				}
			}

			// Prefer RFC 9728 authorization_servers over origin AS metadata.
			// Gateways often publish a local AS that is not the resource's Identity AS.
			if (
				resourceMetadata?.authorization_servers &&
				resourceMetadata.authorization_servers.length > 0
			) {
				// Try every advertised AS in order: the first may be down or
				// answer with metadata that cannot drive an auth-code flow.
				for (const authServerUrl of resourceMetadata.authorization_servers) {
					log.debug(`Authorization server from PRM: ${authServerUrl}`);
					const candidate = await fetchAuthServerMetadata(
						authServerUrl,
						tlsSkipVerify,
						log,
						check,
					);
					if (!candidate) continue;
					const rejection = authServerMetadataRejection(candidate);
					if (rejection) {
						log.warn(`Skipping ${authServerUrl}: ${rejection}`);
						continue;
					}
					authMetadata = candidate;
					break;
				}
			}
			if (!authMetadata) {
				log.debug(`Trying direct OAuth discovery at: ${baseUrl}`);
				authMetadata = await fetchAuthServerMetadata(
					baseUrl,
					tlsSkipVerify,
					log,
					check,
				);
			}
		} else {
			log.debug(
				"401 but no WWW-Authenticate header; trying /.well-known/oauth-authorization-server",
			);
			authMetadata = await fetchAuthServerMetadata(
				baseUrl,
				tlsSkipVerify,
				log,
				check,
			);
		}

		if (!authMetadata) {
			const reason = "401 received but auth server metadata unavailable";
			log.warn(reason);
			return { status: OAuth2DetectionStatus.INCONCLUSIVE, reason };
		}

		const rejection = authServerMetadataRejection(authMetadata);
		if (rejection) {
			log.warn(rejection);
			return {
				status: OAuth2DetectionStatus.INCONCLUSIVE,
				reason: rejection,
			};
		}

		// capa POSTs to these itself (token exchange, refresh, registration).
		for (const endpoint of [
			authMetadata.token_endpoint,
			authMetadata.registration_endpoint,
		]) {
			if (!endpoint) continue;
			try {
				await check(endpoint);
			} catch (error: any) {
				const reason = `Auth server endpoint not allowed: ${error?.message ?? endpoint}`;
				log.warn(reason);
				return { status: OAuth2DetectionStatus.INCONCLUSIVE, reason };
			}
		}

		const scope = resolveOAuthScope({
			resourceMetadata,
			wwwAuthenticateScope,
			authServerScopes: authMetadata.scopes_supported,
		});

		const config: OAuth2Config = {
			authorizationEndpoint: authMetadata.authorization_endpoint,
			tokenEndpoint: authMetadata.token_endpoint,
			resourceServer: resourceMetadata?.resource || serverUrl,
			registrationEndpoint: authMetadata.registration_endpoint,
			...(scope ? { scope } : {}),
		};

		log.success("OAuth2 detected");
		return { status: OAuth2DetectionStatus.REQUIRED, config };
	} catch (error: any) {
		const reason = error?.message ?? "OAuth2 detection failed";
		log.failure(`Error detecting OAuth2: ${reason}`);
		return { status: OAuth2DetectionStatus.INCONCLUSIVE, reason };
	}
}
