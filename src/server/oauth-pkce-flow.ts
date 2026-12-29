import type { CapaDatabase } from "../db/database";
import {
	fetchCheckingRedirects,
	sameOriginOrPublicHttps,
} from "../shared/safe-remote-url";
import { logger } from "../shared/logger";
import { oauthTokenTarget } from "../shared/oauth-token-target";
import type { OAuth2Config } from "../types/oauth";
import {
	generateCodeChallenge,
	generateCodeVerifier,
	generateState,
} from "../utils/pkce";
import {
	resolveAuthorizationEndpoint,
	resolveTokenEndpoint,
} from "./oauth-endpoint-resolve";
import { parseOAuthTokenExchangeResponse } from "./oauth-token-store";
import { sanitizeOAuthScope } from "./oauth-discovery";

const pkceLogger = logger.child("OAuth2PKCE");

/** Optional DCR metadata; localhost matches typical Keycloak trustedHosts policies. */
export function clientUriForRegistration(redirectUri: string): string {
	const redirect = new URL(redirectUri);
	const port = redirect.port ? `:${redirect.port}` : "";
	return `http://localhost${port}`;
}

export const CAPA_LOGO_URI = "https://capa.sh/logo.png";

/**
 * Register a dynamic OAuth client (RFC 7591)
 */
export async function registerClient(
	registrationEndpoint: string,
	redirectUri: string,
): Promise<any> {
	const metadata = {
		client_name: "CAPA - Capabilities Package Manager",
		client_uri: clientUriForRegistration(redirectUri),
		logo_uri: CAPA_LOGO_URI,
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		application_type: "native",
	};
	const register = (body: object) =>
		fetchCheckingRedirects(
			registrationEndpoint,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			},
			sameOriginOrPublicHttps(registrationEndpoint),
		);

	let response = await register(metadata);
	// The logo is cosmetic. Servers that check every client URI against trusted
	// hosts (Keycloak's default anonymous policy) reject capa.sh, so retry without it.
	if (response.status >= 400 && response.status < 500) {
		const { logo_uri: _, ...withoutLogo } = metadata;
		response = await register(withoutLogo);
	}

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`Registration failed: ${response.status} ${errorText}`);
	}

	return await response.json();
}

/**
 * Generate authorization URL for OAuth2 flow with PKCE
 */
export async function generateAuthorizationUrl(
	db: CapaDatabase,
	projectId: string,
	serverId: string,
	oauth2Config: OAuth2Config,
	redirectUri: string,
	log = pkceLogger,
): Promise<{ url: string; state: string }> {
	const codeVerifier = generateCodeVerifier();
	const codeChallenge = generateCodeChallenge(codeVerifier);
	const state = generateState();

	let clientId = oauth2Config.clientId ?? "capa";
	if (!oauth2Config.clientId && oauth2Config.registrationEndpoint) {
		try {
			log.info("Attempting dynamic client registration...");
			const registeredClient = await registerClient(
				oauth2Config.registrationEndpoint,
				redirectUri,
			);
			if (registeredClient && registeredClient.client_id) {
				clientId = registeredClient.client_id;
				log.success(`Registered client: ${clientId}`);

				// A fresh registration owns the secret slot: clear a secret left by a
				// previous registration when the new client is public.
				if (registeredClient.client_secret) {
					db.setVariable(
						projectId,
						`oauth2_client_secret_${serverId}`,
						registeredClient.client_secret,
					);
				} else {
					db.deleteVariable(projectId, `oauth2_client_secret_${serverId}`);
				}
			}
		} catch (error: any) {
			log.warn(`Dynamic registration failed: ${error.message}`);
			log.info("Using default client_id");
		}
	} else if (oauth2Config.clientId) {
		log.debug(`Using embedded clientId from server config`);
	}

	db.storeFlowState(
		state,
		projectId,
		serverId,
		codeVerifier,
		redirectUri,
		clientId,
	);

	db.deleteExpiredFlowStates(10);

	const authorizationEndpoint = resolveAuthorizationEndpoint(oauth2Config);
	if (!authorizationEndpoint) {
		throw new Error(
			"OAuth authorization endpoint is missing. Re-configure the project or reconnect after OAuth discovery succeeds.",
		);
	}
	const authUrl = new URL(authorizationEndpoint);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", clientId);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("state", state);
	authUrl.searchParams.set("code_challenge", codeChallenge);
	authUrl.searchParams.set("code_challenge_method", "S256");

	if (oauth2Config.scope) {
		const scope = sanitizeOAuthScope(oauth2Config.scope);
		if (scope) {
			authUrl.searchParams.set("scope", scope);
		}
	}

	if (oauth2Config.resourceServer) {
		authUrl.searchParams.set("resource", oauth2Config.resourceServer);
	}

	log.info(`Generated authorization URL for ${serverId}`);
	return { url: authUrl.toString(), state };
}

/**
 * Handle OAuth2 callback - exchange authorization code for tokens
 */
export async function handleCallback(
	db: CapaDatabase,
	code: string,
	state: string,
	capabilitiesProvider: (() => Map<string, any>) | undefined,
	log = pkceLogger,
): Promise<{
	success: boolean;
	projectId?: string;
	serverId?: string;
	error?: string;
}> {
	try {
		const flowState = db.getFlowState(state);
		if (!flowState) {
			return { success: false, error: "Invalid or expired state parameter" };
		}

		let code_verifier: string;
		let redirect_uri: string;
		let client_id: string = "capa";

		try {
			const stateData = JSON.parse(flowState.code_verifier);
			code_verifier = stateData.code_verifier;
			redirect_uri = stateData.redirect_uri || flowState.redirect_uri;
			client_id = stateData.client_id || "capa";
		} catch {
			code_verifier = flowState.code_verifier;
			redirect_uri = flowState.redirect_uri;
		}

		const { project_id, server_id } = flowState;

		db.deleteFlowState(state);

		if (!capabilitiesProvider) {
			return { success: false, error: "Project capabilities not found" };
		}
		const capabilities = capabilitiesProvider()?.get(project_id) || null;
		if (!capabilities) {
			return { success: false, error: "Project capabilities not found" };
		}

		const server = capabilities.servers.find((s: any) => s.id === server_id);
		if (!server || !server.def.oauth2) {
			return { success: false, error: "Server OAuth2 config not found" };
		}

		const oauth2Config = server.def.oauth2 as OAuth2Config;
		const tokenEndpoint = resolveTokenEndpoint(oauth2Config);
		if (!tokenEndpoint) {
			return {
				success: false,
				error: "OAuth token endpoint is missing for this server",
			};
		}

		const clientSecret = db.getVariable(
			project_id,
			`oauth2_client_secret_${server_id}`,
		);

		log.info("Exchanging code for tokens");
		log.debug(`client_id: ${client_id}`);
		log.debug(`token_endpoint: ${tokenEndpoint}`);

		db.setVariable(project_id, `oauth2_client_id_${server_id}`, client_id);

		const tokenParams: Record<string, string> = {
			grant_type: "authorization_code",
			code: code,
			redirect_uri: redirect_uri,
			client_id: client_id,
			code_verifier: code_verifier,
		};

		if (oauth2Config.resourceServer) {
			tokenParams.resource = oauth2Config.resourceServer;
		}

		if (clientSecret) {
			tokenParams.client_secret = clientSecret;
		}

		const tokenResponse = await fetchCheckingRedirects(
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

		if (!tokenResponse.ok) {
			const errorText = await tokenResponse.text();
			log.failure(`Token exchange failed: ${errorText}`);
			return {
				success: false,
				error: "Failed to exchange authorization code for tokens",
			};
		}

		const tokenData = await tokenResponse.json();
		const parsed = parseOAuthTokenExchangeResponse(tokenData);
		if (parsed.error || !parsed.accessToken) {
			const message =
				parsed.error || "Token response did not include access_token";
			log.failure(`Token exchange failed: ${message}`);
			return {
				success: false,
				error: "Failed to exchange authorization code for tokens",
			};
		}

		const expiresAt =
			parsed.expiresIn && Number.isFinite(parsed.expiresIn)
				? Date.now() + parsed.expiresIn * 1000
				: undefined;

		db.setOAuthToken(project_id, server_id, {
			access_token: parsed.accessToken,
			refresh_token: parsed.refreshToken,
			token_type: parsed.tokenType || "Bearer",
			expires_at: expiresAt,
			scope: parsed.scope,
			target: oauthTokenTarget(db, project_id, server.def),
		});

		log.success(`Tokens stored for ${server_id}`);
		return { success: true, projectId: project_id, serverId: server_id };
	} catch (error: any) {
		log.failure(`Callback error: ${error.message}`);
		return {
			success: false,
			error: error.message || "Token exchange failed",
		};
	}
}
