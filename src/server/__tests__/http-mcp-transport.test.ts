import { afterEach, describe, expect, it } from "bun:test";
import { HttpMCPTransport } from "../http-mcp-transport";

describe("HttpMCPTransport redirects", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	async function send(url: string, location: string) {
		const hits: string[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			// Anything else and the runtime follows the redirect itself, unchecked.
			expect(init?.redirect).toBe("manual");
			hits.push(String(input));
			return hits.length === 1
				? new Response(null, { status: 307, headers: { location } })
				: Response.json({ jsonrpc: "2.0", id: 1, result: {} });
		}) as unknown as typeof fetch;
		const transport = new HttpMCPTransport(url, "p", "s", {} as any, {} as any, { url });
		const error = await transport
			.send({ jsonrpc: "2.0", id: 1, method: "ping" })
			.then(() => null, (e: Error) => e);
		return { hits, error };
	}

	it("does not let a public server redirect a request to a private address", async () => {
		const { hits, error } = await send("https://93.184.216.34/mcp", "http://169.254.169.254/latest");
		expect(hits).toEqual(["https://93.184.216.34/mcp"]);
		expect(error).not.toBeNull();
	});

	it("follows redirects on the same origin and between private hosts", async () => {
		for (const location of ["/mcp/", "http://localhost:9999/mcp"]) {
			const { hits, error } = await send("http://127.0.0.1:4000/mcp", location);
			expect(error).toBeNull();
			expect(hits).toHaveLength(2);
		}
	});
});
