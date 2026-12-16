import { afterEach, describe, expect, it } from "bun:test";
import {
	buildOAuthAuthorizationServerMetadataUrl,
	detectOAuth2Requirement,
	OAuth2DetectionStatus,
	resolveOAuthScope,
	sanitizeOAuthScope,
} from "../oauth-discovery";

describe("buildOAuthAuthorizationServerMetadataUrl", () => {
	it("uses origin-root well-known for issuers without a path", () => {
		expect(
			buildOAuthAuthorizationServerMetadataUrl("https://auth.example.com"),
		).toBe("https://auth.example.com/.well-known/oauth-authorization-server");
	});

	it("inserts well-known between host and path for path-based issuers (RFC 8414)", () => {
		expect(
			buildOAuthAuthorizationServerMetadataUrl(
				"https://auth.example.com/realms/tenant",
			),
		).toBe(
			"https://auth.example.com/.well-known/oauth-authorization-server/realms/tenant",
		);
	});

	it("strips a trailing slash from the issuer path", () => {
		expect(
			buildOAuthAuthorizationServerMetadataUrl(
				"https://auth.example.com/tenant1/",
			),
		).toBe(
			"https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
		);
	});
});

describe("resolveOAuthScope", () => {
	it("prefers protected-resource scopes over the auth-server catalog", () => {
		expect(
			resolveOAuthScope({
				resourceMetadata: {
					resource: "https://gateway.example.test/mcp",
					authorization_servers: ["https://auth.example.test/realms/x"],
					scopes_supported: [
						"openid",
						"email",
						"profile",
						"offline_access",
						"api.read",
					],
				},
				authServerScopes: [
					"openid",
					"profile",
					"roles",
					"service_account",
					"web-origins",
				],
			}),
		).toBe("openid email profile offline_access api.read");
	});

	it("falls back to the WWW-Authenticate scope hint", () => {
		expect(
			resolveOAuthScope({
				wwwAuthenticateScope: "openid profile email",
				authServerScopes: ["openid", "service_account"],
			}),
		).toBe("openid profile email");
	});
});

describe("sanitizeOAuthScope", () => {
	it("removes scopes invalid for user-facing authorization_code clients", () => {
		expect(
			sanitizeOAuthScope(
				"openid profile email offline_access roles service_account web-origins",
			),
		).toBe("openid profile email offline_access");
	});
});

describe("detectOAuth2Requirement", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("follows a private server's probe redirect to another private origin", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "http://127.0.0.1:7001/mcp") {
				return new Response(null, { status: 307, headers: { location: "http://127.0.0.1:7002/mcp" } });
			}
			if (url === "http://127.0.0.1:7002/mcp") {
				return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement("http://127.0.0.1:7001/mcp");
		expect(result.status).toBe(OAuth2DetectionStatus.NOT_REQUIRED);
	});

	it("detects OAuth2 for path-based authorization servers via RFC 9728 metadata", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp-gateway.example.test/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: {
						"WWW-Authenticate":
							'Bearer error="invalid_token", resource_metadata="https://mcp-gateway.example.test/.well-known/oauth-protected-resource/mcp"',
					},
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-protected-resource/mcp"
			) {
				return Response.json({
					resource: "https://mcp-gateway.example.test/mcp",
					authorization_servers: [
						"https://mcp-auth.example.test/realms/tenant",
					],
					scopes_supported: [
						"openid",
						"email",
						"profile",
						"offline_access",
						"api.read",
					],
				});
			}
			if (
				url ===
				"https://mcp-auth.example.test/.well-known/oauth-authorization-server/realms/tenant"
			) {
				return Response.json({
					authorization_endpoint:
						"https://mcp-auth.example.test/realms/tenant/protocol/openid-connect/auth",
					token_endpoint:
						"https://mcp-auth.example.test/realms/tenant/protocol/openid-connect/token",
					grant_types_supported: ["authorization_code"],
					response_types_supported: ["code"],
					scopes_supported: [
						"openid",
						"profile",
						"roles",
						"service_account",
						"web-origins",
					],
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp-gateway.example.test/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.REQUIRED);
		if (result.status !== OAuth2DetectionStatus.REQUIRED) return;
		expect(result.config.authorizationEndpoint).toBe(
			"https://mcp-auth.example.test/realms/tenant/protocol/openid-connect/auth",
		);
		expect(result.config.tokenEndpoint).toBe(
			"https://mcp-auth.example.test/realms/tenant/protocol/openid-connect/token",
		);
		expect(result.config.scope).toBe(
			"openid email profile offline_access api.read",
		);
		expect(result.config.resourceServer).toBe(
			"https://mcp-gateway.example.test/mcp",
		);
	});

	it("prefers PRM authorization_servers over a reachable origin AS", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp-gateway.example.test/v2/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: {
						"WWW-Authenticate":
							'Bearer error="invalid_token", resource_metadata="https://mcp-gateway.example.test/.well-known/oauth-protected-resource/v2/mcp"',
					},
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-protected-resource/v2/mcp"
			) {
				return Response.json({
					resource: "https://mcp-gateway.example.test/v2/mcp",
					authorization_servers: [
						"https://identity.example.test/issuer/abc",
					],
					scopes_supported: ["read:me", "offline_access"],
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({
					authorization_endpoint:
						"https://mcp-gateway.example.test/v1/authorize",
					token_endpoint: "https://mcp-gateway.example.test/v1/token",
					registration_endpoint:
						"https://mcp-gateway.example.test/v1/register",
					grant_types_supported: ["authorization_code"],
					response_types_supported: ["code"],
				});
			}
			if (
				url ===
				"https://identity.example.test/.well-known/oauth-authorization-server/issuer/abc"
			) {
				return Response.json({
					authorization_endpoint:
						"https://identity.example.test/authorize",
					token_endpoint: "https://identity.example.test/token",
					registration_endpoint:
						"https://identity.example.test/register",
					grant_types_supported: ["authorization_code"],
					response_types_supported: ["code"],
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp-gateway.example.test/v2/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.REQUIRED);
		if (result.status !== OAuth2DetectionStatus.REQUIRED) return;
		expect(result.config.authorizationEndpoint).toBe(
			"https://identity.example.test/authorize",
		);
		expect(result.config.tokenEndpoint).toBe(
			"https://identity.example.test/token",
		);
		expect(result.config.registrationEndpoint).toBe(
			"https://identity.example.test/register",
		);
		expect(result.config.scope).toBe("read:me offline_access");
		expect(result.config.resourceServer).toBe(
			"https://mcp-gateway.example.test/v2/mcp",
		);
	});

	it("discovers path-aware PRM when WWW-Authenticate omits resource_metadata", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp-gateway.example.test/v2/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-protected-resource/v2/mcp"
			) {
				return Response.json({
					resource: "https://mcp-gateway.example.test/v2/mcp",
					authorization_servers: ["https://identity.example.test"],
					scopes_supported: ["read:me"],
				});
			}
			if (
				url ===
				"https://identity.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({
					authorization_endpoint:
						"https://identity.example.test/authorize",
					token_endpoint: "https://identity.example.test/token",
					grant_types_supported: ["authorization_code"],
					response_types_supported: ["code"],
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp-gateway.example.test/v2/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.REQUIRED);
		if (result.status !== OAuth2DetectionStatus.REQUIRED) return;
		expect(result.config.authorizationEndpoint).toBe(
			"https://identity.example.test/authorize",
		);
	});

	it("falls through to the next advertised authorization server when the first is unavailable", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp-gateway.example.test/v2/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: {
						"WWW-Authenticate":
							'Bearer resource_metadata="https://mcp-gateway.example.test/.well-known/oauth-protected-resource/v2/mcp"',
					},
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-protected-resource/v2/mcp"
			) {
				return Response.json({
					resource: "https://mcp-gateway.example.test/v2/mcp",
					authorization_servers: [
						"https://down.example.test",
						"https://identity.example.test",
					],
				});
			}
			if (
				url === "https://down.example.test/.well-known/oauth-authorization-server"
			) {
				return new Response("", { status: 503 });
			}
			if (
				url ===
				"https://identity.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({
					authorization_endpoint: "https://identity.example.test/authorize",
					token_endpoint: "https://identity.example.test/token",
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp-gateway.example.test/v2/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.REQUIRED);
		if (result.status !== OAuth2DetectionStatus.REQUIRED) return;
		expect(result.config.authorizationEndpoint).toBe(
			"https://identity.example.test/authorize",
		);
	});

	it("ignores an advertised server that returns incomplete metadata and uses the origin AS", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp-gateway.example.test/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
				});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-protected-resource/mcp"
			) {
				return Response.json({
					resource: "https://mcp-gateway.example.test/mcp",
					authorization_servers: ["https://empty.example.test"],
				});
			}
			if (
				url === "https://empty.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({});
			}
			if (
				url ===
				"https://mcp-gateway.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({
					authorization_endpoint: "https://mcp-gateway.example.test/authorize",
					token_endpoint: "https://mcp-gateway.example.test/token",
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp-gateway.example.test/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.REQUIRED);
		if (result.status !== OAuth2DetectionStatus.REQUIRED) return;
		expect(result.config.authorizationEndpoint).toBe(
			"https://mcp-gateway.example.test/authorize",
		);
	});

	it("returns inconclusive when the only reachable metadata is incomplete", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (
				url === "https://mcp.example.test/mcp" &&
				init?.method === "POST"
			) {
				return new Response("", {
					status: 401,
					headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
				});
			}
			if (
				url === "https://mcp.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({ issuer: "https://mcp.example.test" });
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement("https://mcp.example.test/mcp");
		expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
	});

	it("returns inconclusive when the MCP server is unreachable", async () => {
		globalThis.fetch = (async () => {
			throw new DOMException("The operation was aborted.", "AbortError");
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://unreachable.example.test/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
	});

	it("returns not_required on a successful unauthenticated initialize", async () => {
		globalThis.fetch = (async () =>
			new Response("", { status: 200 })) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://open.example.test/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.NOT_REQUIRED);
	});

	it("returns inconclusive for ambiguous client errors that are not 401", async () => {
		for (const status of [400, 403, 404]) {
			globalThis.fetch = (async () =>
				new Response("", { status })) as unknown as typeof fetch;

			const result = await detectOAuth2Requirement(
				"https://ambiguous.example.test/mcp",
			);
			expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
			if (result.status === OAuth2DetectionStatus.INCONCLUSIVE) {
				expect(result.reason).toContain(String(status));
			}
		}
	});

	it("returns inconclusive when metadata lacks authorization_code support", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "https://mcp.example.test/mcp" && init?.method === "POST") {
				return new Response("", {
					status: 401,
					headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
				});
			}
			if (
				url ===
				"https://mcp.example.test/.well-known/oauth-authorization-server"
			) {
				return Response.json({
					authorization_endpoint: "https://auth.example.test/authorize",
					token_endpoint: "https://auth.example.test/token",
					grant_types_supported: ["client_credentials"],
					response_types_supported: ["token"],
				});
			}
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		const result = await detectOAuth2Requirement(
			"https://mcp.example.test/mcp",
		);
		expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
		if (result.status === OAuth2DetectionStatus.INCONCLUSIVE) {
			expect(result.reason).toContain("authorization_code");
		}
	});

	it("does not follow discovery URLs from a public server into private addresses", async () => {
		const hits: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			hits.push(url);
			if (url === "https://8.8.8.8/mcp") {
				return new Response("", {
					status: 401,
					headers: {
						"WWW-Authenticate":
							'Bearer resource_metadata="http://169.254.169.254/latest/meta-data"',
					},
				});
			}
			if (url.startsWith("https://8.8.8.8/.well-known/oauth-protected-resource")) {
				return Response.json({ authorization_servers: ["http://127.0.0.1:8080"] });
			}
			if (url === "https://8.8.8.8/.well-known/oauth-authorization-server") {
				return Response.json({
					authorization_endpoint: "https://8.8.8.8/authorize",
					token_endpoint: "http://127.0.0.1:8080/token",
					registration_endpoint: "https://8.8.8.8/register",
				});
			}
			return new Response("", { status: 404 });
		}) as typeof fetch;

		const result = await detectOAuth2Requirement("https://8.8.8.8/mcp");

		expect(hits.some((u) => /169\.254|127\.0\.0\.1/.test(u))).toBe(false);
		expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
		if (result.status === OAuth2DetectionStatus.INCONCLUSIVE) {
			expect(result.reason).toContain("not allowed");
		}
	});

	it("keeps the strict check for a public server on plain http", async () => {
		const hits: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			hits.push(url);
			if (url === "http://8.8.8.8/mcp") {
				return new Response("", {
					status: 401,
					headers: { "WWW-Authenticate": 'Bearer resource_metadata="http://127.0.0.1:8080/prm"' },
				});
			}
			if (url === "http://8.8.8.8/.well-known/oauth-authorization-server") {
				return Response.json({
					authorization_endpoint: "http://8.8.8.8/authorize",
					token_endpoint: "http://127.0.0.1:8080/token",
				});
			}
			return new Response("", { status: 404 });
		}) as typeof fetch;

		const result = await detectOAuth2Requirement("http://8.8.8.8/mcp");

		expect(hits.some((u) => u.includes("127.0.0.1"))).toBe(false);
		expect(result.status).toBe(OAuth2DetectionStatus.INCONCLUSIVE);
	});
});
