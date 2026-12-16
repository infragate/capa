import { afterEach, describe, expect, it } from "bun:test";
import {
	CAPA_LOGO_URI,
	clientUriForRegistration,
	registerClient,
} from "../oauth-pkce-flow";

describe("registerClient", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	// Answers each registration with the next status; records the bodies sent.
	function mockRegistration(statuses: number[]) {
		const bodies: Record<string, unknown>[] = [];
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(init.body as string));
			const status = statuses[bodies.length - 1];
			return new Response(
				status === 201 ? JSON.stringify({ client_id: "abc" }) : "rejected",
				{ status },
			);
		}) as unknown as typeof fetch;
		return bodies;
	}

	it("sends the CAPA logo", async () => {
		const bodies = mockRegistration([201]);
		const client = await registerClient("https://as/register", "http://127.0.0.1:5912/cb");
		expect(client.client_id).toBe("abc");
		expect(bodies).toHaveLength(1);
		expect(bodies[0].logo_uri).toBe(CAPA_LOGO_URI);
	});

	it("retries without the logo when the server rejects the metadata", async () => {
		const bodies = mockRegistration([403, 201]);
		const client = await registerClient("https://as/register", "http://127.0.0.1:5912/cb");
		expect(client.client_id).toBe("abc");
		expect(bodies).toHaveLength(2);
		expect("logo_uri" in bodies[1]).toBe(false);
		expect(bodies[1].redirect_uris).toEqual(["http://127.0.0.1:5912/cb"]);
	});

	it("does not retry on a server error", async () => {
		const bodies = mockRegistration([500]);
		await expect(
			registerClient("https://as/register", "http://127.0.0.1:5912/cb"),
		).rejects.toThrow("Registration failed: 500");
		expect(bodies).toHaveLength(1);
	});
});

describe("clientUriForRegistration", () => {
	it("uses localhost with the redirect URI port", () => {
		expect(
			clientUriForRegistration(
				"http://127.0.0.1:5912/api/projects/demo/oauth/callback",
			),
		).toBe("http://localhost:5912");
	});

	it("omits the port when the redirect URI uses the default HTTP port", () => {
		expect(
			clientUriForRegistration("http://127.0.0.1/api/projects/demo/oauth/callback"),
		).toBe("http://localhost");
	});
});
