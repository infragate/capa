import type { CapaDatabase } from "../db/database";
import {
	fetchCheckingRedirects,
	sameOriginOrPublicHttps,
} from "../shared/safe-remote-url";
import { logger } from "../shared/logger";
import { isPermanentRefreshFailure } from "../shared/oauth-refresh";
import { isOAuthTokenForServer } from "../shared/oauth-token-target";
import type { MCPServerDefinition } from "../types/capabilities";
import type { OAuthTokenRow } from "../types/database";
import type { OAuth2Config } from "../types/oauth";
import { resolveTokenEndpoint } from "./oauth-endpoint-resolve";

const tokenLogger = logger.child("OAuth2TokenStore");

/** The server a token is used for: its url and OAuth2 endpoints. */
export type OAuthServerDef = Pick<MCPServerDefinition, "url" | "oauth2">;

/**
 * The stored token, unless the server or its token endpoint changed since the
 * user signed in. It is kept then, so undoing the change needs no new sign-in.
 */
function usableToken(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	def: OAuthServerDef,
): OAuthTokenRow | null {
	const token = db.getOAuthToken(projectId, serverId);
	return token && isOAuthTokenForServer(db, projectId, token, def) ? token : null;
}

function resolveStoredClientId(
	projectId: string,
	serverId: string,
	oauth2Config: OAuth2Config,
	db: CapaDatabase,
): string {
	return (
		db.getVariable(projectId, `oauth2_client_id_${serverId}`) ||
		oauth2Config.clientId ||
		"capa"
	);
}

function parseRefreshTokenResponse(raw: unknown): {
	accessToken?: string;
	refreshToken?: string;
	tokenType?: string;
	expiresIn?: number;
	scope?: string;
	error?: string;
} {
	return parseOAuthTokenExchangeResponse(raw);
}

/** Shared parser for OAuth token endpoint JSON (exchange + refresh). */
export function parseOAuthTokenExchangeResponse(raw: unknown): {
	accessToken?: string;
	refreshToken?: string;
	tokenType?: string;
	expiresIn?: number;
	scope?: string;
	error?: string;
} {
	if (!raw || typeof raw !== "object") {
		return { error: "Token response was not a JSON object" };
	}
	const body = raw as Record<string, unknown>;
	if (body.ok === false && typeof body.error === "string") {
		return { error: body.error };
	}
	if (typeof body.error === "string") {
		return { error: body.error };
	}
	const accessToken =
		typeof body.access_token === "string" ? body.access_token : undefined;
	const refreshToken =
		typeof body.refresh_token === "string" ? body.refresh_token : undefined;
	const tokenType =
		typeof body.token_type === "string" ? body.token_type : undefined;
	const scope = typeof body.scope === "string" ? body.scope : undefined;
	const expiresInRaw = body.expires_in;
	const expiresIn =
		typeof expiresInRaw === "number"
			? expiresInRaw
			: typeof expiresInRaw === "string"
				? Number(expiresInRaw)
				: undefined;
	if (!accessToken) {
		return { error: "Token response did not include access_token" };
	}
	return { accessToken, refreshToken, tokenType, scope, expiresIn };
}

/**
 * Refresh access token using refresh token
 */
export async function refreshAccessToken(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	def: OAuthServerDef,
	log = tokenLogger,
): Promise<boolean> {
	try {
		const oauth2Config = (def.oauth2 ?? {}) as OAuth2Config;
		const tokenData = db.getOAuthToken(projectId, serverId);
		if (tokenData && !isOAuthTokenForServer(db, projectId, tokenData, def)) {
			log.warn(`Not refreshing ${serverId}: its url or token endpoint changed since sign-in`);
			return false;
		}
		if (!tokenData || !tokenData.refresh_token) {
			log.failure(`No refresh token available for ${serverId}`);
			if (tokenData) {
				db.deleteOAuthToken(projectId, serverId);
				log.info(`Deleted incomplete token for ${serverId}`);
			}
			return false;
		}

		log.info(`Refreshing access token for ${serverId}`);

		const clientId = resolveStoredClientId(
			projectId,
			serverId,
			oauth2Config,
			db,
		);
		const clientSecret = db.getVariable(
			projectId,
			`oauth2_client_secret_${serverId}`,
		);

		const tokenParams: Record<string, string> = {
			grant_type: "refresh_token",
			refresh_token: tokenData.refresh_token,
			client_id: clientId,
		};

		const resourceServer = oauth2Config.resourceServer;
		if (resourceServer) {
			tokenParams.resource = resourceServer;
		}

		if (clientSecret) {
			tokenParams.client_secret = clientSecret;
		}

		const tokenEndpoint = resolveTokenEndpoint(oauth2Config);
		if (!tokenEndpoint) {
			log.failure(`No token endpoint for ${serverId}`);
			return false;
		}

		const response = await fetchCheckingRedirects(
			tokenEndpoint,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams(tokenParams).toString(),
			},
			sameOriginOrPublicHttps(tokenEndpoint),
		);

		if (!response.ok) {
			const body = await response.text();
			log.failure(
				`Token refresh failed: ${response.status} ${response.statusText}`,
			);
			if (isPermanentRefreshFailure(undefined, response, body)) {
				db.deleteOAuthToken(projectId, serverId);
				log.info(`Deleted invalid token for ${serverId}`);
			} else {
				log.warn(`Transient refresh failure for ${serverId}, keeping token`);
			}
			return false;
		}

		const parsed = parseRefreshTokenResponse(await response.json());
		if (parsed.error || !parsed.accessToken) {
			const message = parsed.error || "Token response did not include access_token";
			log.failure(`Token refresh failed: ${message}`);
			// Only wipe when the AS explicitly marks the token invalid/expired.
			if (isPermanentRefreshFailure(undefined, response, message)) {
				db.deleteOAuthToken(projectId, serverId);
				log.info(`Deleted invalid token for ${serverId}`);
			} else {
				log.warn(`Transient refresh failure for ${serverId}, keeping token`);
			}
			return false;
		}

		const expiresAt =
			parsed.expiresIn && Number.isFinite(parsed.expiresIn)
				? Date.now() + parsed.expiresIn * 1000
				: undefined;

		db.setOAuthToken(projectId, serverId, {
			access_token: parsed.accessToken,
			refresh_token: parsed.refreshToken || tokenData.refresh_token || undefined,
			token_type: parsed.tokenType || "Bearer",
			expires_at: expiresAt,
			scope: parsed.scope || tokenData.scope || undefined,
		});

		log.success(`Access token refreshed for ${serverId}`);
		return true;
	} catch (error: any) {
		log.failure(`Token refresh error: ${error.message}`);
		if (isPermanentRefreshFailure(error)) {
			db.deleteOAuthToken(projectId, serverId);
			log.info(`Deleted failed token for ${serverId}`);
		} else {
			log.warn(`Transient refresh error for ${serverId}, keeping token`);
		}
		return false;
	}
}

/**
 * Get access token for a server (with automatic refresh if expired)
 */
export async function getAccessToken(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	def: OAuthServerDef,
	log = tokenLogger,
): Promise<string | null> {
	const tokenData = usableToken(db, projectId, serverId, def);
	if (!tokenData) {
		return null;
	}

	if (tokenData.expires_at) {
		const expiresIn = tokenData.expires_at - Date.now();
		if (expiresIn < 5 * 60 * 1000) {
			log.info("Token expired or expiring soon, refreshing...");
			const refreshed = await refreshAccessToken(
				db,
				projectId,
				serverId,
				def,
				log,
			);
			if (!refreshed) {
				return null;
			}
			const updatedToken = db.getOAuthToken(projectId, serverId);
			return updatedToken?.access_token || null;
		}
	}

	return tokenData.access_token;
}

/**
 * Check if a server has valid OAuth2 credentials
 */
export function isServerConnected(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	def: OAuthServerDef,
): boolean {
	return !!usableToken(db, projectId, serverId, def);
}

/**
 * Disconnect OAuth2 connection (delete tokens)
 */
export function disconnect(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	log = tokenLogger,
): void {
	db.deleteOAuthToken(projectId, serverId);
	log.info(`Disconnected ${serverId}`);
}
