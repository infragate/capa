import type { ArrayCapabilitySection } from "../shared/capabilities";
import { secretHint } from "../shared/secret-crypto";
import { extractRequiredVariables } from "../shared/variable-resolver";
import type { Capabilities } from "../types/capabilities";
import {
	handleAppend,
	handleDelete,
	handleReorder,
	handleUpdate,
} from "./capabilities-mutations";
import {
	type CapabilitiesRouteDeps,
	CONFIRM_SURFACE_HEADER,
	type ConfigureAfterWrite,
	isArrayCapabilitySection,
	snapshotCapabilitiesFile,
} from "./capabilities-route-helpers";
import {
	handleFromRegistry,
	handlePatchOptions,
	handlePutAgents,
	handlePutProviders,
} from "./capabilities-special-routes";
import { matchRoute } from "./match-route";

export type { CapabilitiesRouteDeps, ConfigureAfterWrite };
export { isArrayCapabilitySection };

const CAP_SECTION =
	":section(skills|servers|tools|plugins|subagents|rules|hooks)";

/**
 * Route dispatcher for `/api/projects/:id/capabilities…` mutations.
 * Returns null if the path is not a capabilities mutation route.
 */
/** One capabilities write per project at a time (snapshot, write, check, rollback). */
const writeQueues = new Map<string, Promise<unknown>>();

export function handleCapabilitiesMutation(
	deps: CapabilitiesRouteDeps,
	projectId: string,
	path: string,
	method: string,
	request: Request,
): Promise<Response | null> {
	if (method === "GET") return mutateCapabilities(deps, projectId, path, method, request);
	const run = (writeQueues.get(projectId) ?? Promise.resolve()).then(() =>
		mutateCapabilities(deps, projectId, path, method, request),
	);
	const settled = run.catch(() => {});
	writeQueues.set(projectId, settled);
	void settled.then(() => {
		if (writeQueues.get(projectId) === settled) writeQueues.delete(projectId);
	});
	return run;
}

async function mutateCapabilities(
	deps: CapabilitiesRouteDeps,
	projectId: string,
	path: string,
	method: string,
	request: Request,
): Promise<Response | null> {
	const base = `/api/projects/${projectId}/capabilities`;
	if (!path.startsWith(base)) return null;

	const rest = path.slice(base.length);

	// Snapshot the file before a write so an unconfirmed executable-surface
	// change can be put back (reorders never change the surface).
	if (method !== "GET" && !rest.endsWith("/order")) {
		const before = await snapshotCapabilitiesFile(deps.db, projectId);
		if (before !== null) {
			deps = {
				...deps,
				surfaceGuard: {
					before,
					confirm: request.headers.get(CONFIRM_SURFACE_HEADER),
				},
			};
		}
	}

	// PATCH /capabilities/options
	if (rest === "/options" && method === "PATCH") {
		return handlePatchOptions(deps, projectId, request);
	}

	// PUT /capabilities/agents — replace or clear the agents object
	if (rest === "/agents" && method === "PUT") {
		return handlePutAgents(deps, projectId, request);
	}

	// PUT /capabilities/providers — replace the providers list
	if (rest === "/providers" && method === "PUT") {
		return handlePutProviders(deps, projectId, request);
	}

	// POST /capabilities/skills/from-registry
	if (rest === "/skills/from-registry" && method === "POST") {
		return handleFromRegistry(deps, projectId, request, "skills");
	}

	// POST /capabilities/plugins/from-registry
	if (rest === "/plugins/from-registry" && method === "POST") {
		return handleFromRegistry(deps, projectId, request, "plugins");
	}

	// POST /capabilities/:section
	const post = matchRoute(rest, `/${CAP_SECTION}`);
	if (post && method === "POST") {
		return handleAppend(
			deps,
			projectId,
			post.section as ArrayCapabilitySection,
			request,
		);
	}

	// PUT /capabilities/:section/order
	const order = matchRoute(rest, `/${CAP_SECTION}/order`);
	if (order && method === "PUT") {
		return handleReorder(
			deps,
			projectId,
			order.section as ArrayCapabilitySection,
			request,
		);
	}

	// PATCH|DELETE /capabilities/:section/:entryId
	const entry = matchRoute(rest, `/${CAP_SECTION}/:entryId`);
	if (entry) {
		const section = entry.section as ArrayCapabilitySection;
		if (method === "PATCH") {
			return handleUpdate(deps, projectId, section, entry.entryId, request);
		}
		if (method === "DELETE") {
			return handleDelete(deps, projectId, section, entry.entryId, request);
		}
	}

	return null;
}

/** Variable catalog helpers used by the server. */
const INTERNAL_OAUTH_VAR = /^oauth2_client_(id|secret)_/;

export function buildVariablesResponse(
	capabilities: Capabilities | null,
	values: Record<string, string>,
): {
	required: string[];
	catalog: string[];
	secrets: Array<{ name: string; isSet: boolean; hint: string }>;
} {
	const required = (
		capabilities ? extractRequiredVariables(capabilities) : []
	).filter((name) => !INTERNAL_OAUTH_VAR.test(name));
	const catalog = Object.keys(values)
		.filter((name) => !INTERNAL_OAUTH_VAR.test(name))
		.sort();
	const names = new Set([...required, ...catalog]);
	const secrets = [...names].sort().map((name) => {
		const value = values[name];
		const isSet = typeof value === "string" && value.length > 0;
		const hint = isSet ? secretHint(value) : "";
		return { name, isSet, hint };
	});
	return { required, catalog, secrets };
}
