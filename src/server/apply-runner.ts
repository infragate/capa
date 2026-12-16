import { readFileSync } from "fs";
import { applyProject } from "../cli/commands/install-tasks/apply";
import { listWrapWorkspacesForProject } from "../cli/utils/wrap/workspace";
import { isPathInside } from "../shared/paths";
import type { CapaDatabase } from "../db/database";
import { parseCapabilitiesText } from "../shared/capabilities";
import { approveFromUi, unconfirmedSurface } from "../shared/executable-surface";
import { logger } from "../shared/logger";
import { computeInstallFingerprint } from "../shared/install-fingerprint";
import { detectCapabilitiesFile } from "../shared/paths";
import { withProjectLock } from "../shared/project-lock";
import type { Capabilities } from "../types/capabilities";
import { CONFIRM_SURFACE_HEADER } from "./capabilities-route-helpers";
import { matchRoute } from "./match-route";

/** Sections whose change can add, remove or re-auth tools (D2). */
const CONFIGURE_SECTIONS = [
	"servers",
	"tools",
	"plugins",
	"providers",
	"options",
] as const;

/** Server apply waits this long for a running `capa install` before giving up. */
const LOCK_WAIT_MS = 10 * 60 * 1000;

export interface ApplyResult {
	applyId: string;
	/** Finished with no failures and no errors. */
	ok: boolean;
	/** False when the apply stopped early (or never started). */
	completed: boolean;
	added: number;
	failed: number;
	skipped: number;
	errors: string[];
	/**
	 * Problems with the project's layout (e.g. a skills folder that links
	 * outside the project). Running again won't fix them; not in `errors`.
	 */
	setup: string[];
	warnings: string[];
	/** Things capa could not do for the user, e.g. "start a new agent session". */
	notices: string[];
	needsCredentials: boolean;
	missingVariables: string[];
	oauth2Servers: Array<{ serverId: string; isConnected: boolean }>;
	finishedAt: number;
}

export interface ApplyStatus {
	running: boolean;
	queued: boolean;
	applyId?: string;
	task?: string;
	last?: ApplyResult;
}

export interface ApplyRunnerDeps {
	db: CapaDatabase;
	serverUrl: () => string;
	/** In-process configure (OAuth detection + tool validation). */
	configure: (
		projectId: string,
		capabilities: Capabilities,
		onProgress: (event: Record<string, unknown>) => void,
	) => Promise<Record<string, unknown>>;
	emit: (
		projectId: string,
		event: "apply-progress" | "apply-done",
		data: unknown,
	) => void;
	/** Swappable for tests. */
	apply?: typeof applyProject;
	/** Providers of the project's wrap workspaces (none: not wrapped). */
	wrapProviders?: (projectPath: string) => Promise<string[]>;
}

async function wrapProviders(projectPath: string): Promise<string[]> {
	return (await listWrapWorkspacesForProject(projectPath)).map((w) => w.providerId);
}

interface ProjectState {
	running?: Promise<void>;
	applyId?: string;
	queuedId?: string;
	task?: string;
	last?: ApplyResult;
	/** Authored capabilities the last completed apply ran with. */
	lastCaps?: Capabilities;
	/**
	 * Run OAuth detection and tool validation even if nothing changed: Apply /
	 * Retry, or the last configure failed and has to succeed before it's skipped.
	 */
	forceConfigure?: boolean;
	/** Credential state from the last configure; kept while configure is skipped. */
	credentials?: Pick<
		ApplyResult,
		"needsCredentials" | "missingVariables" | "oauth2Servers"
	>;
}

interface ConfigureResultShape {
	needsCredentials?: boolean;
	missingVariables?: string[];
	oauth2Servers?: Array<{ serverId: string; isConnected: boolean }>;
	toolValidation?: Array<{ success: boolean; pendingAuth?: boolean }>;
}

/** A configure that ran and validated every tool that isn't waiting on credentials. */
function configureSucceeded(result: ConfigureResultShape | undefined): boolean {
	if (!result) return false;
	return (result.toolValidation ?? []).every((t) => t.success || t.pendingAuth);
}

let nextId = 0;
function newApplyId(): string {
	nextId += 1;
	return `${Date.now().toString(36)}-${nextId}`;
}

/** Which configure-relevant sections differ (all of them when there's no previous run). */
export function configureSectionsChanged(
	previous: Capabilities | undefined,
	next: Capabilities,
): boolean {
	if (!previous) return true;
	return CONFIGURE_SECTIONS.some(
		(key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]),
	);
}

function changed(
	previous: Capabilities | undefined,
	next: Capabilities,
	key: keyof Capabilities,
): boolean {
	return (
		JSON.stringify(previous?.[key] ?? []) !== JSON.stringify(next[key] ?? [])
	);
}

/**
 * Applies a project's capabilities to its real tree after a Web UI save, the
 * way `capa install` would (#375). One apply runs per project at a time and
 * saves that land during a run collapse into one follow-up run, which reads
 * the file again when it starts.
 */
export class ApplyRunner {
	private readonly projects = new Map<string, ProjectState>();
	private readonly log = logger.child("CapaServer").child("Apply");

	constructor(private readonly deps: ApplyRunnerDeps) {}

	/**
	 * Queue an apply for the project; returns the id of the run that will cover it.
	 * `force` re-runs configure too, e.g. after the user saved a missing credential.
	 */
	schedule(projectId: string, opts: { force?: boolean } = {}): string {
		const st = this.state(projectId);
		if (opts.force) st.forceConfigure = true;
		if (st.running) {
			st.queuedId ??= newApplyId();
			return st.queuedId;
		}
		const applyId = newApplyId();
		this.start(projectId, st, applyId);
		return applyId;
	}

	status(projectId: string): ApplyStatus {
		const st = this.projects.get(projectId);
		return {
			running: !!st?.running,
			queued: !!st?.queuedId,
			applyId: st?.applyId,
			task: st?.task,
			last: st?.last,
		};
	}

	/** Resolves once nothing is running or queued for the project. */
	async whenIdle(projectId: string): Promise<void> {
		while (this.projects.get(projectId)?.running) {
			await this.projects.get(projectId)?.running;
		}
	}

	private state(projectId: string): ProjectState {
		let st = this.projects.get(projectId);
		if (!st) {
			st = {};
			this.projects.set(projectId, st);
		}
		return st;
	}

	private start(projectId: string, st: ProjectState, applyId: string): void {
		st.applyId = applyId;
		st.task = undefined;
		st.running = this.run(projectId, st, applyId).finally(() => {
			st.running = undefined;
			st.task = undefined;
			const queued = st.queuedId;
			if (queued) {
				st.queuedId = undefined;
				this.start(projectId, st, queued);
			}
		});
	}

	private async run(
		projectId: string,
		st: ProjectState,
		applyId: string,
	): Promise<void> {
		const progress = (task: string, output?: string) => {
			st.task = task;
			this.deps.emit(projectId, "apply-progress", { applyId, task, output });
		};
		let result: ApplyResult;
		try {
			result = await this.applyOnce(projectId, st, applyId, progress);
		} catch (err) {
			// Never let an apply take down a request or the daemon.
			const message = err instanceof Error ? err.message : String(err);
			this.log.warn(`Apply failed for ${projectId}: ${message}`);
			result = emptyResult(applyId, { completed: false, errors: [message] });
		}
		st.last = result;
		this.deps.emit(projectId, "apply-done", result);
	}

	/**
	 * Wrapped, and capa never installed into the real tree itself: no install
	 * state (every real install records one, MCP-only ones too) and no managed
	 * files there.
	 */
	private async wrapCheckProvider(
		projectId: string,
		projectPath: string,
		capabilities: Capabilities,
	): Promise<string | undefined> {
		if (capabilities.providers?.length) return undefined;
		if (this.deps.db.getProjectProviders(projectId).length) return undefined;
		return (await (this.deps.wrapProviders ?? wrapProviders)(projectPath))[0];
	}

	async isWrapOnly(projectId: string, projectPath: string): Promise<boolean> {
		const { db } = this.deps;
		if (db.getProjectInstallState(projectId)) return false;
		if (db.getManagedFiles(projectId).some((file) => isPathInside(file, projectPath))) {
			return false;
		}
		const providers = this.deps.wrapProviders ?? wrapProviders;
		return (await providers(projectPath)).length > 0;
	}

	private async applyOnce(
		projectId: string,
		st: ProjectState,
		applyId: string,
		progress: (task: string, output?: string) => void,
	): Promise<ApplyResult> {
		const project = this.deps.db.getProject(projectId);
		if (!project) throw new Error("Project not found");
		const file = await detectCapabilitiesFile(project.path);
		if (!file) throw new Error("No capabilities file found in project");
		// Check and apply the same bytes, so an edit landing in between can't
		// slip an unconfirmed command through.
		const capabilitiesText = readFileSync(file.path, "utf8");
		const capabilities = parseCapabilitiesText(capabilitiesText, file.format);
		const unconfirmed = unconfirmedSurface(projectId, capabilities);
		if (unconfirmed) {
			return emptyResult(applyId, {
				completed: false,
				errors: [
					"The capabilities file runs commands that haven't been confirmed. Use Retry to review them.",
				],
				...st.credentials,
			});
		}
		// applyProject rewrites `providers` with the resolved list.
		const authored = structuredClone(capabilities);
		const previous = st.lastCaps;
		const runConfigure =
			!!st.forceConfigure || configureSectionsChanged(previous, authored);
		st.forceConfigure = false;

		// A project used only through `capa wrap` keeps capa's files in the wrap
		// shadows, never in the real tree (which may hold the user's own
		// .claude/skills, symlinks and all). Validate credentials, write nothing.
		const wrapOnly = await this.isWrapOnly(projectId, project.path);
		const checkAs = wrapOnly
			? await this.wrapCheckProvider(projectId, project.path, capabilities)
			: undefined;
		const apply = this.deps.apply ?? applyProject;
		const outcome = await withProjectLock(
			projectId,
			"server",
			() =>
				apply(projectId, {
					projectPath: project.path,
					identityPath: project.path,
					capabilitiesFile: file,
					capabilitiesText,
					capabilities,
					serverUrl: this.deps.serverUrl(),
					// The UI edits the file; it doesn't choose providers for later installs.
					persistProviders: false,
					noProjectWrites: wrapOnly,
					// A wrap-only project may name no providers and have none stored
					// (wrap doesn't store its own): check it as the wrapped agent.
					flagProvider: checkAs,
					// `where`/`which` from the daemon flash console windows on Windows,
					// so check PATH only when the options (and so requiresCommands) changed.
					skipPrerequisites: !runConfigure,
					// The UI opens its own credentials panel.
					skipCredentialOpen: true,
					skipConfigure: !runConfigure,
					configure: (caps, onProgress) =>
						this.deps.configure(projectId, caps, onProgress),
					db: this.deps.db,
					reporter: {
						start: (title) => progress(title),
						output: (title, output) => progress(title, output),
						end: () => {},
					},
				}),
			{
				waitMs: LOCK_WAIT_MS,
				onWait: () => progress("Waiting for capa install to finish"),
			},
		);

		const { ctx } = outcome;
		if (outcome.completed) st.lastCaps = authored;
		if (runConfigure) {
			const configureResult = ctx.configureResult as
				| ConfigureResultShape
				| undefined;
			// Keep probing on later saves until validation goes through.
			if (!configureSucceeded(configureResult)) st.forceConfigure = true;
			if (configureResult) {
				st.credentials = {
					needsCredentials: !!configureResult.needsCredentials,
					missingVariables: configureResult.missingVariables ?? [],
					oauth2Servers: (configureResult.oauth2Servers ?? []).map((s) => ({
						serverId: s.serverId,
						isConnected: s.isConnected,
					})),
				};
			}
		}
		const setup = new Set(ctx.setupFailures ?? []);
		const errors = [...ctx.failures, ...ctx.errors].filter((e) => !setup.has(e));
		if (outcome.error !== undefined) {
			const message =
				outcome.error instanceof Error
					? outcome.error.message
					: String(outcome.error);
			// Stop mode throws the setup failure it just recorded: still setup.
			if (!setup.has(message)) errors.push(message);
		}
		const result = emptyResult(applyId, {
			completed: outcome.completed,
			added: ctx.added,
			failed: ctx.failed,
			skipped: ctx.skipped,
			errors: [...new Set(errors)],
			setup: [...setup],
			warnings: [...new Set(ctx.warnings)],
			notices: [
				...(wrapOnly ? [WRAP_ONLY_NOTICE] : []),
				...noticesFor(previous, authored, ctx.capabilitiesToUse, ctx.mcpConfigChanged),
			],
			// Skipping configure leaves the last known credential state standing.
			...st.credentials,
		});
		return result;
	}
}

const WRAP_ONLY_NOTICE =
	"This project runs through capa wrap, so capa didn't write files into the project folder. Running wrap sessions pick up changes on their own.";

/**
 * What the user still has to do themselves. Kept as plain strings (D6): capa
 * can't restart an agent, and in expose-all a running agent never re-lists tools.
 */
function noticesFor(
	previous: Capabilities | undefined,
	authored: Capabilities,
	merged: Capabilities,
	mcpConfigChanged: string[] = [],
): string[] {
	const notices: string[] = [];
	if (mcpConfigChanged.length > 0) {
		notices.push(
			`Reload ${mcpConfigChanged.join(", ")} so it picks up the capa MCP server.`,
		);
	}
	const exposure = merged.options?.toolExposure ?? "expose-all";
	if (
		exposure === "expose-all" &&
		previous &&
		(changed(previous, authored, "servers") ||
			changed(previous, authored, "tools") ||
			changed(previous, authored, "plugins"))
	) {
		notices.push(
			"Agents that are already running keep the tools they started with. Start a new agent session to use the new tools.",
		);
	}
	if (previous && changed(previous, authored, "hooks")) {
		notices.push("Hook changes take effect in new agent sessions.");
	}
	return notices;
}

function emptyResult(
	applyId: string,
	fields: Partial<ApplyResult>,
): ApplyResult {
	const result: ApplyResult = {
		applyId,
		ok: false,
		completed: true,
		added: 0,
		failed: 0,
		skipped: 0,
		errors: [],
		setup: [],
		warnings: [],
		notices: [],
		needsCredentials: false,
		missingVariables: [],
		oauth2Servers: [],
		finishedAt: Date.now(),
		...fields,
	};
	result.ok =
		result.completed &&
		result.failed === 0 &&
		result.errors.length === 0 &&
		result.setup.length === 0;
	return result;
}

/**
 * `GET /api/projects/:id/apply`: the apply status, plus `pending` when the
 * project differs from what was last applied (same check as `capa status`),
 * e.g. after an edit on disk (D3).
 * `POST /api/projects/:id/apply`: apply now, configure included.
 */
export async function dispatchApply(
	runner: ApplyRunner,
	db: CapaDatabase,
	path: string,
	method: string,
	request?: Request,
): Promise<Response | null> {
	const match = matchRoute(path, "/api/projects/:projectId/apply");
	if (!match) return null;
	const { projectId } = match;
	const project = db.getProject(projectId);
	if (!project) {
		return Response.json({ error: "Project not found" }, { status: 404 });
	}
	if (method === "POST") {
		// Same check as a save (D4): an apply never runs commands nobody confirmed.
		const file = await detectCapabilitiesFile(project.path);
		if (file) {
			let unconfirmed: ReturnType<typeof unconfirmedSurface> = null;
			let parsed: Capabilities | null = null;
			try {
				parsed = parseCapabilitiesText(readFileSync(file.path, "utf8"), file.format);
				unconfirmed = unconfirmedSurface(projectId, parsed);
			} catch {
				// An unparsable file fails in the apply itself, with the parse error.
			}
			if (unconfirmed) {
				if (request?.headers.get(CONFIRM_SURFACE_HEADER) !== unconfirmed.fingerprint) {
					return Response.json(
						{
							error: "This apply runs new commands. Confirm to continue.",
							needsConfirmation: true,
							fingerprint: unconfirmed.fingerprint,
							surface: unconfirmed.surface,
						},
						{ status: 409 },
					);
				}
				if (parsed) approveFromUi(projectId, parsed);
			}
		}
		return Response.json({
			applyId: runner.schedule(projectId, { force: true }),
		});
	}
	if (method === "GET") {
		const status = runner.status(projectId);
		const installed = db.getProjectInstallState(projectId);
		const current = await computeInstallFingerprint(project.path);
		const pending =
			!(await runner.isWrapOnly(projectId, project.path)) &&
			!status.running &&
			!status.queued &&
			current !== null &&
			installed?.fingerprint !== current;
		return Response.json({ ...status, pending });
	}
	return null;
}
