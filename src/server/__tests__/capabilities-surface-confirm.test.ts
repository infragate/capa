import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { CapaDatabase } from "../../db/database";
import {
	collectExecutableSurface,
	fingerprintExecutableSurface,
	readConfirmedFingerprint,
	writeConfirmedFingerprint,
} from "../../shared/executable-surface";
import { parseCapabilitiesFile } from "../../shared/capabilities";
import type { RegistryManager } from "../../shared/registries/manager";
import { CONFIRM_SURFACE_HEADER } from "../capabilities-route-helpers";
import {
	type CapabilitiesRouteDeps,
	handleCapabilitiesMutation,
} from "../capabilities-routes";

const PROJECT = "surface-proj";
const SERVERS = `/api/projects/${PROJECT}/capabilities/servers`;
const STDIO = { id: "local", type: "mcp", def: { cmd: "node", args: ["server.js"] } };

describe("executable-surface confirmation for Web UI saves (D4)", () => {
	let home: string;
	let file: string;
	let deps: CapabilitiesRouteDeps;
	let refreshed: number;
	let applied: number;
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "capa-surface-"));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		file = join(home, "capabilities.yaml");
		writeFileSync(file, "# mine\nproviders:\n  - cursor\nservers: []\n");
		refreshed = 0;
		applied = 0;
		deps = {
			db: { getProject: () => ({ path: home }) } as unknown as CapaDatabase,
			registryManager: {} as RegistryManager,
			configure: async () => ({}),
			refreshCapabilities: async () => {
				refreshed++;
				return {};
			},
			scheduleApply: () => {
				applied++;
				return "apply-1";
			},
		};
	});

	afterEach(() => {
		// Assigning undefined would store the string "undefined".
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});

	const send = (method: string, path: string, body?: unknown, confirm?: string) =>
		handleCapabilitiesMutation(
			deps,
			PROJECT,
			path,
			method,
			new Request(`http://localhost${path}`, {
				method,
				headers: confirm ? { [CONFIRM_SURFACE_HEADER]: confirm } : {},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);

	it("refuses a save that adds a stdio server until it is confirmed", async () => {
		const before = readFileSync(file, "utf8");
		const res = await send("POST", SERVERS, STDIO);
		expect(res?.status).toBe(409);
		const body = await res!.json();
		expect(body.needsConfirmation).toBe(true);
		expect(body.surface).toContain("node server.js");
		// Nothing written, nothing refreshed or applied.
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(refreshed).toBe(0);
		expect(applied).toBe(0);

		const ok = await send("POST", SERVERS, STDIO, body.fingerprint);
		expect(ok?.status).toBe(200);
		expect((await ok!.json()).applyId).toBe("apply-1");
		const caps = await parseCapabilitiesFile(file, "yaml");
		expect(caps.servers.map((s) => s.id)).toEqual(["local"]);
		expect(readFileSync(file, "utf8")).toContain("# mine");
		// The next `capa install` won't ask again.
		expect(readConfirmedFingerprint(PROJECT)).toBe(body.fingerprint);
		expect(applied).toBe(1);
	});

	it("rejects a fingerprint that doesn't match what the save would run", async () => {
		const res = await send("POST", SERVERS, STDIO, "not-the-fingerprint");
		expect(res?.status).toBe(409);
	});

	it("saves without asking when nothing new would run", async () => {
		// An HTTP server runs nothing locally.
		const res = await send("POST", SERVERS, {
			id: "remote",
			type: "mcp",
			def: { url: "https://example.com/mcp" },
		});
		expect(res?.status).toBe(200);
		expect(applied).toBe(1);
	});

	it("a refused save never undoes an overlapping save", async () => {
		const remote = { id: "remote", type: "mcp", def: { url: "https://example.com/mcp" } };
		const [refused, saved] = await Promise.all([send("POST", SERVERS, STDIO), send("POST", SERVERS, remote)]);
		expect(refused?.status).toBe(409);
		expect(saved?.status).toBe(200);
		const caps = await parseCapabilitiesFile(file, "yaml");
		expect(caps.servers.map((s) => s.id)).toEqual(["remote"]);
	});

	it("saves a removal from a confirmed surface without asking", async () => {
		writeFileSync(
			file,
			"providers:\n  - cursor\nservers:\n  - id: a\n    type: mcp\n    def:\n      cmd: node\n      args: [a.js]\n  - id: b\n    type: mcp\n    def:\n      cmd: node\n      args: [b.js]\n",
		);
		const confirmed = fingerprintExecutableSurface(
			collectExecutableSurface(await parseCapabilitiesFile(file, "yaml")),
		);
		writeConfirmedFingerprint(PROJECT, confirmed);

		const res = await send("DELETE", `${SERVERS}/b`);
		expect(res?.status).toBe(200);
		const caps = await parseCapabilitiesFile(file, "yaml");
		expect(caps.servers.map((s) => s.id)).toEqual(["a"]);
	});
});
