import { approveVariablesInUse } from "../shared/executable-surface";
import { logger } from "../shared/logger";
import { oauthTokenTarget } from "../shared/oauth-token-target";
import type { Capabilities } from "../types/capabilities";
import type { CapaDatabase } from "./database";

/**
 * Upgrade step for installs from before stored secrets were tied to a server:
 * accept the servers each project last ran with, so existing users are asked
 * (or have to sign in) again only when a url or token endpoint changes.
 */
export function recordSecretTargets(db: CapaDatabase): void {
	for (const { id: projectId } of db.getAllProjects()) {
		try {
			const raw = db.getProjectCapabilities(projectId);
			if (!raw) continue;
			const capabilities = JSON.parse(raw) as Capabilities;
			const servers = new Map((capabilities.servers ?? []).map((s) => [s.id, s.def]));
			for (const token of db.getAllOAuthTokens(projectId)) {
				const def = servers.get(token.server_id);
				if (def?.url) {
					db.setMissingOAuthTokenTarget(token.id, oauthTokenTarget(db, projectId, def));
				}
			}
			approveVariablesInUse(projectId, capabilities);
		} catch (error) {
			// Fails closed: that project's servers ask for approval or sign-in.
			logger.warn(
				`Could not carry over secret approvals for ${projectId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}
