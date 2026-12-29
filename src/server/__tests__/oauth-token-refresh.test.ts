import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { CapaDatabase } from "../../db/database";
import { oauthTokenTarget } from "../../shared/oauth-token-target";
import { resetSecretCryptoForTests } from "../../shared/secret-crypto";
import {
	parseOAuthTokenExchangeResponse,
	refreshAccessToken,
} from "../oauth-token-store";

describe("parseOAuthTokenExchangeResponse", () => {
	it("accepts standard OAuth token responses", () => {
		expect(
			parseOAuthTokenExchangeResponse({
				access_token: "new-access",
				refresh_token: "new-refresh",
				token_type: "Bearer",
				expires_in: 3600,
				scope: "openid profile",
			}),
		).toEqual({
			accessToken: "new-access",
			refreshToken: "new-refresh",
			tokenType: "Bearer",
			expiresIn: 3600,
			scope: "openid profile",
		});
	});

	it("treats ok:false payloads without access_token as errors", () => {
		expect(
			parseOAuthTokenExchangeResponse({
				ok: false,
				error: "invalid_refresh_token",
			}),
		).toEqual({ error: "invalid_refresh_token" });
	});
});

const serverDef = (oauth2: object) => ({ url: "https://example.com/mcp", oauth2 });

describe("refreshAccessToken", () => {
	let db: CapaDatabase;
	let tempDir: string;
	let prevHome: string | undefined;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "capa-mcp-refresh-test-"));
		prevHome = process.env.HOME;
		process.env.HOME = tempDir;
		resetSecretCryptoForTests();
		db = new CapaDatabase(join(tempDir, "test.db"));
		db.setOAuthToken("p1", "mcp-server", {
			access_token: "old-access",
			refresh_token: "old-refresh",
			token_type: "Bearer",
			expires_at: Date.now() - 60_000,
			target: oauthTokenTarget(db, "p1", serverDef({ tokenEndpoint: "https://example.com/token" })),
		});
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		db.close();
		resetSecretCryptoForTests();
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps the token when a 200 payload fails without an explicit invalid/expired marker", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ ok: false, error: "temporarily_unavailable" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(false);
		expect(db.getOAuthToken("p1", "mcp-server")?.refresh_token).toBe(
			"old-refresh",
		);
	});

	it("keeps the token on bare 403 without an explicit invalid/expired marker", async () => {
		globalThis.fetch = (async () =>
			new Response("forbidden", {
				status: 403,
				headers: { "Content-Type": "text/plain" },
			})) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(false);
		expect(db.getOAuthToken("p1", "mcp-server")?.refresh_token).toBe(
			"old-refresh",
		);
	});

	it("deletes the token when the AS explicitly reports invalid_grant", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "invalid_grant" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(false);
		expect(db.getOAuthToken("p1", "mcp-server")).toBeNull();
	});

	it("deletes the token when a 200 error payload explicitly says invalid_refresh", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ ok: false, error: "invalid_refresh_token" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(false);
		expect(db.getOAuthToken("p1", "mcp-server")).toBeNull();
	});

	it("uses embedded clientId from oauth2 config when no stored variable exists", async () => {
		let body = "";
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			body = String(init?.body ?? "");
			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(true);
		expect(new URLSearchParams(body).get("client_id")).toBe("test-app-id");
	});

	it("includes resource on refresh when resourceServer is configured", async () => {
		let body = "";
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			body = String(init?.body ?? "");
			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationEndpoint: "https://example.com/authorize",
			tokenEndpoint: "https://example.com/token",
			resourceServer: "https://mcp.example.test/v2/mcp",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(true);
		expect(new URLSearchParams(body).get("resource")).toBe(
			"https://mcp.example.test/v2/mcp",
		);
	});

	it("refreshes when oauth2 config only has legacy tokenUrl alias", async () => {
		let postedUrl = "";
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			postedUrl = String(input);
			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const ok = await refreshAccessToken(db, "p1", "mcp-server", serverDef({
			authorizationUrl: "https://example.com/authorize",
			tokenUrl: "https://example.com/token",
			resourceServer: "https://example.com",
			clientId: "test-app-id",
		}));

		expect(ok).toBe(true);
		expect(postedUrl).toBe("https://example.com/token");
	});
});
