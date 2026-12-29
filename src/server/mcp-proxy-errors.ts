export class MCPSessionExpiredError extends Error {
	constructor() {
		super("MCP session expired or not found");
		this.name = "MCPSessionExpiredError";
	}
}

/**
 * Thrown from `createHttpClient` when an OAuth2-protected server has no
 * active connection. Tolerant callers (install-time validation, default
 * `listTools`) catch this and degrade silently — so a disconnected server
 * doesn't spam 401s. On-demand callers (an explicit `capa sh` tool call,
 * `listTools` with `throwOnError`) rethrow it as a user-facing
 * "Authentication failed" instead of the misleading "Could not connect."
 */
export class MCPOAuthDisconnectedError extends Error {
	constructor(
		public readonly serverId: string,
		serverChanged = false,
	) {
		super(
			`Authentication failed for "${serverId}". ${
				serverChanged
					? "Its URL or token endpoint changed since you signed in. Check the change in the capabilities file, then reconnect OAuth2."
					: "Please reconnect OAuth2."
			}`,
		);
		this.name = "MCPOAuthDisconnectedError";
	}
}

/** Thrown when a connect/list/execute is attempted on a server the user has not enabled. */
export class MCPServerDisabledError extends Error {
	constructor(public readonly serverId: string) {
		super(
			`MCP server "${serverId}" is off. Enable it in the project UI to use its tools.`,
		);
		this.name = "MCPServerDisabledError";
	}
}

/** Thrown when a stdio MCP launch is not on the project allowlist. */
export class MCPStdioUntrustedError extends Error {
	constructor(public readonly serverId: string) {
		super(
			`Cannot start MCP server "${serverId}": its launch command or secret source is not approved for this project. Run "capa install" to review and approve it.`,
		);
		this.name = "MCPStdioUntrustedError";
	}
}
