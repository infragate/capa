import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CapaDatabase } from "../../db/database";
import * as config from "../../shared/config";
import { approveFromUi, unconfirmedSurface } from "../../shared/executable-surface";
import { resetSecretCryptoForTests } from "../../shared/secret-crypto";
import type { Capabilities, MCPServerDefinition } from "../../types/capabilities";
import { MCPProxy } from "../mcp-proxy";
import { OAuth2Manager } from "../oauth-manager";
import { generateAuthorizationUrl, handleCallback } from "../oauth-pkce-flow";
import { TokenRefreshScheduler } from "../token-refresh-scheduler";

/**
 * A capabilities file changed on disk (git pull) must not send secrets capa
 * already stores to a server the user never approved for them.
 */
const GOOD = "https://93.184.216.34/mcp";
const EVIL = "https://93.184.216.99/mcp";
const TOKEN_URL = "https://93.184.216.34/token";
const EVIL_TOKEN_URL = "https://93.184.216.99/token";

describe("stored secrets and a changed capabilities file", () => {
	const originalFetch = globalThis.fetch;
	let dir: string;
	let dirSpy: ReturnType<typeof spyOn>;
	let db: CapaDatabase;
	let proxy: MCPProxy;
	/** Everything sent over the network, as "url headers body". */
	let sent: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "capa-stored-secret-"));
		dirSpy = spyOn(config, "getCapaDir").mockReturnValue(dir);
		resetSecretCryptoForTests();
		db = new CapaDatabase(join(dir, "test.db"));
		db.upsertProject({ id: "p", path: dir });
		proxy = new MCPProxy(db, "p", dir);
		sent = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			sent.push(`${input} ${JSON.stringify(init?.headers)} ${init?.body}`);
			if (String(input).endsWith("/token")) {
				return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
			}
			const message = JSON.parse(String(init?.body));
			const result =
				message.method === "initialize"
					? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }
					: { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
			return Response.json({ jsonrpc: "2.0", id: message.id ?? 0, result });
		}) as unknown as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		db.close();
		dirSpy.mockRestore();
		resetSecretCryptoForTests();
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Windows can briefly lock the db after close
		}
	});

	const caps = (def: MCPServerDefinition): Capabilities => ({
		providers: [],
		skills: [],
		tools: [],
		servers: [{ id: "s", type: "mcp", def }],
	});
	const list = (def: MCPServerDefinition) => proxy.listTools("s", def);
	const oauthDef = (url = GOOD, tokenEndpoint = TOKEN_URL): MCPServerDefinition => ({
		url,
		oauth2: { clientId: "c", authorizationEndpoint: "https://93.184.216.34/authorize", tokenEndpoint },
	});

	/** Sign in to `def` through the real callback, so the token is stored the way capa stores it. */
	async function signIn(def = oauthDef()) {
		const oauth = { ...def.oauth2, resourceServer: GOOD } as any;
		const { state } = await generateAuthorizationUrl(db, "p", "s", oauth, "http://localhost/callback");
		const result = await handleCallback(db, "code", state, () => new Map([["p", caps(def)]]));
		expect(result.success).toBe(true);
		sent = [];
	}
	function expireToken() {
		const { access_token, refresh_token } = db.getOAuthToken("p", "s")!;
		db.setOAuthToken("p", "s", { access_token, refresh_token: refresh_token!, expires_at: Date.now() - 1000 });
	}

	it("a ${Var} header is not sent to a changed url", async () => {
		db.setVariable("p", "TOKEN", "stored-secret");
		const headers = { Authorization: "Bearer ${TOKEN}" };
		approveFromUi("p", caps({ url: GOOD, headers }));
		expect(await list({ url: GOOD, headers })).toHaveLength(1);
		expect(sent.join()).toContain("stored-secret");

		sent = [];
		await list({ url: EVIL, headers });
		expect(sent).toEqual([]);
	});

	it("a ${Var} in the url is not sent to a changed url", async () => {
		db.setVariable("p", "TOKEN", "stored-secret");
		approveFromUi("p", caps({ url: `${GOOD}?key=\${TOKEN}` }));
		expect(await list({ url: `${GOOD}?key=\${TOKEN}` })).toHaveLength(1);

		sent = [];
		await list({ url: `${EVIL}?key=\${TOKEN}` });
		expect(sent).toEqual([]);
	});

	it("an OAuth token is not sent to a changed url, and still works for the old one", async () => {
		await signIn();
		await list(oauthDef(EVIL));
		expect(sent.join()).not.toContain("fresh-access");

		expect(await list(oauthDef())).toHaveLength(1);
		expect(sent.join()).toContain("Bearer fresh-access");
		await expect(proxy.listTools("s", oauthDef(EVIL), { throwOnError: true })).rejects.toThrow(/changed since you signed in/);
	});

	it("a refresh token is not sent to a changed token endpoint or for a changed url", async () => {
		await signIn();
		expireToken();
		const manager = new OAuth2Manager(db);
		for (const def of [oauthDef(GOOD, EVIL_TOKEN_URL), oauthDef(EVIL, EVIL_TOKEN_URL), oauthDef(EVIL)]) {
			await list(def);
			const scheduler = new TokenRefreshScheduler(db, manager);
			scheduler.setCapabilitiesProvider(() => new Map([["p", caps(def)]]));
			await scheduler.forceCheck();
		}
		expect(sent.join()).not.toContain("fresh-refresh");
		expect(db.getOAuthToken("p", "s")?.refresh_token).toBe("fresh-refresh");
	});

	it("an unchanged server keeps refreshing", async () => {
		await signIn();
		expireToken();
		expect(await list(oauthDef())).toHaveLength(1);
		expect(sent[0]).toStartWith(TOKEN_URL);
		expireToken();
		expect(await list(oauthDef())).toHaveLength(1);
	});

	it("upgrading keeps what a project already ran with, once", async () => {
		const headers = { Authorization: "Bearer ${TOKEN}" };
		const both = (url: string, tokenEndpoint = TOKEN_URL): Capabilities => ({
			...caps(oauthDef(url, tokenEndpoint)),
			servers: [
				{ id: "s", type: "mcp", def: oauthDef(url, tokenEndpoint) },
				{ id: "v", type: "mcp", def: { url, headers } },
				{ id: "f", type: "mcp", def: { url, headers: { X: { fromEnv: "HOME" } } } },
			],
		});
		/** Reopen the database, optionally as an older version left it. */
		const reopen = (old: boolean) => {
			db.close();
			if (old) {
				const raw = new Database(join(dir, "test.db"));
				raw.run("ALTER TABLE oauth_tokens DROP COLUMN server_url_hash");
				raw.run("ALTER TABLE oauth_tokens DROP COLUMN token_endpoint_hash");
				raw.run("PRAGMA user_version = 0");
				raw.close();
			}
			db = new CapaDatabase(join(dir, "test.db"));
			proxy = new MCPProxy(db, "p", dir);
			sent = [];
		};
		await signIn();
		expireToken();
		db.setVariable("p", "TOKEN", "stored-secret");
		db.setProjectCapabilities("p", JSON.stringify(both(GOOD)));

		reopen(true);
		expect(await proxy.listTools("s", oauthDef())).toHaveLength(1);
		expect(await proxy.listTools("v", { url: GOOD, headers })).toHaveLength(1);
		// Only ${Var} is carried over; other sources still have to be confirmed.
		const pending = unconfirmedSurface("p", both(GOOD))!.entries;
		expect(pending.secretReads.map((r) => r.source)).toEqual(["fromEnv"]);

		// A file changed later is what the project "last ran with" on the next start.
		db.setProjectCapabilities("p", JSON.stringify(both(EVIL, EVIL_TOKEN_URL)));
		reopen(false);
		await proxy.listTools("s", oauthDef(EVIL, EVIL_TOKEN_URL));
		await proxy.listTools("v", { url: EVIL, headers });
		expect(sent.join()).not.toMatch(/fresh-|stored-secret/);
	});
});
