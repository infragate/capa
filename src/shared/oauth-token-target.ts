import { createHash } from "crypto";
import type { CapaDatabase } from "../db/database";
import { resolveTokenEndpoint } from "../server/oauth-endpoint-resolve";
import type { MCPServerDefinition } from "../types/capabilities";
import type { OAuthTokenRow } from "../types/database";
import { resolveVariables } from "./variable-resolver";

/**
 * Where a server's OAuth tokens may be sent. Hashed because a resolved url can
 * hold a secret. Accepts authored and resolved defs: both give the same target.
 */
export function oauthTokenTarget(
	db: CapaDatabase,
	projectId: string,
	def: Pick<MCPServerDefinition, "url" | "oauth2">,
): Pick<OAuthTokenRow, "server_url_hash" | "token_endpoint_hash"> {
	const hash = (url: string | undefined) =>
		url
			? createHash("sha256").update(resolveVariables(url, projectId, db)).digest("hex")
			: null;
	return {
		server_url_hash: hash(def.url),
		token_endpoint_hash: hash(resolveTokenEndpoint(def.oauth2)),
	};
}

/**
 * False when the capabilities file now points the server, or its token
 * endpoint, somewhere other than where the user signed in. An endpoint that
 * isn't known yet (not discovered) is no mismatch; nothing is sent to it.
 */
export function isOAuthTokenForServer(
	db: CapaDatabase,
	projectId: string,
	token: OAuthTokenRow,
	def: Pick<MCPServerDefinition, "url" | "oauth2">,
): boolean {
	const target = oauthTokenTarget(db, projectId, def);
	return (
		target.server_url_hash !== null &&
		target.server_url_hash === token.server_url_hash &&
		(target.token_endpoint_hash === null ||
			target.token_endpoint_hash === token.token_endpoint_hash)
	);
}
