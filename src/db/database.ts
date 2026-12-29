import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import { restrictDatabaseFileMode } from "../shared/config";
import type {
	GitIntegration,
	MCPSubprocess,
	OAuthFlowStateRow,
	OAuthTokenRow,
	Project,
	ProjectInstallState,
	RegistryRecord,
	RegistryStatus,
	Session,
	ToolCallRecord,
	ToolCallStats,
	ToolInitState,
} from "../types/database";
import { GitIntegrationsRepo } from "./git-integrations";
import { ManagedFilesRepo } from "./managed-files";
import { type ManagedHookRow, ManagedHooksRepo } from "./managed-hooks";
import { ManagedInstructionTargetsRepo } from "./managed-instruction-targets";
import { MCPSubprocessesRepo } from "./mcp-subprocesses";
import { OAuthFlowStateRepo } from "./oauth-flow-state";
import { OAuthTokensRepo, type OAuthTokenTarget } from "./oauth-tokens";
import { ProjectsRepo } from "./projects";
import { RegistriesRepo, type RegistryUpsertInput } from "./registries";
import { recordSecretTargets } from "./migrate-secret-targets";
import { migrateSecretsAtRest } from "./migrate-secrets";
import { initSchema } from "./schema";
import { SessionsRepo } from "./sessions";
import {
	type InstalledSubAgent,
	type SubAgentInstallationInput,
	type SubAgentInstallationRemoval,
	SubAgentsRepo,
} from "./sub-agents";
import {
	type ActivityCorrelationLookup,
	type ToolCallFinish,
	type ToolCallInsert,
	type ToolCallListOptions,
	type ToolCallListResult,
	ToolCallsRepo,
} from "./tool-calls";
import { ToolInitStateRepo } from "./tool-init-state";
import { VariablesRepo } from "./variables";

/** How long a write waits for another process's lock before failing. */
export const DATABASE_BUSY_TIMEOUT_MS = 5000;

export class CapaDatabase {
	private db: Database;
	private projects: ProjectsRepo;
	private sessions: SessionsRepo;
	private variables: VariablesRepo;
	private managedFiles: ManagedFilesRepo;
	private managedHooks: ManagedHooksRepo;
	private managedInstructionTargets: ManagedInstructionTargetsRepo;
	private oauthTokens: OAuthTokensRepo;
	private oauthFlowState: OAuthFlowStateRepo;
	private gitIntegrations: GitIntegrationsRepo;
	private toolInitState: ToolInitStateRepo;
	private toolCalls: ToolCallsRepo;
	private subAgents: SubAgentsRepo;
	private mcpSubprocesses: MCPSubprocessesRepo;
	private registries: RegistriesRepo;
	/** Stored secrets that don't decrypt with the current master key (#305). */
	readonly undecryptableSecrets: number;

	constructor(dbPath: string) {
		// Ensure parent directory exists before creating database
		const dbDir = dirname(dbPath);
		mkdirSync(dbDir, { recursive: true });

		this.db = new Database(dbPath, { create: true });
		// The CLI, the server, and hook processes (activity-ingest) open this
		// file concurrently. Without a busy timeout SQLite fails immediately
		// with "database is locked" when another process holds the write lock.
		this.db.run(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
		restrictDatabaseFileMode(dbPath);
		initSchema(this.db);
		this.undecryptableSecrets = migrateSecretsAtRest(this.db).undecryptable;

		this.projects = new ProjectsRepo(this.db);
		this.sessions = new SessionsRepo(this.db);
		this.variables = new VariablesRepo(this.db);
		this.managedFiles = new ManagedFilesRepo(this.db);
		this.managedHooks = new ManagedHooksRepo(this.db);
		this.managedInstructionTargets = new ManagedInstructionTargetsRepo(this.db);
		this.oauthTokens = new OAuthTokensRepo(this.db);
		this.oauthFlowState = new OAuthFlowStateRepo(this.db);
		this.gitIntegrations = new GitIntegrationsRepo(this.db);
		this.toolInitState = new ToolInitStateRepo(this.db);
		this.toolCalls = new ToolCallsRepo(this.db);
		this.subAgents = new SubAgentsRepo(this.db);
		this.mcpSubprocesses = new MCPSubprocessesRepo(this.db);
		this.registries = new RegistriesRepo(this.db);

		// Once per database: later runs would accept whatever is configured by then.
		const { user_version } = this.db.query("PRAGMA user_version").get() as {
			user_version: number;
		};
		if (user_version < 1) {
			recordSecretTargets(this);
			this.db.run("PRAGMA user_version = 1");
		}
	}

	// Project operations
	upsertProject(project: Omit<Project, "created_at" | "updated_at">): void {
		return this.projects.upsert(project);
	}

	getProject(id: string): Project | null {
		return this.projects.get(id);
	}

	getProjectByPath(path: string): Project | null {
		return this.projects.getByPath(path);
	}

	getAllProjects(): Project[] {
		return this.projects.getAll();
	}

	deleteProject(projectId: string): void {
		return this.projects.delete(projectId);
	}

	// Project provider operations
	setProjectProviders(projectId: string, providers: string[]): void {
		return this.projects.setProviders(projectId, providers);
	}

	setProjectInstallState(projectId: string, state: ProjectInstallState): void {
		this.projects.setInstallState(projectId, state);
	}

	getProjectInstallState(projectId: string): ProjectInstallState | null {
		return this.projects.getInstallState(projectId);
	}

	getProjectProviders(projectId: string): string[] {
		return this.projects.getProviders(projectId);
	}

	// Sub-agent operations
	upsertSubAgent(
		projectId: string,
		agentId: string,
		installation?: SubAgentInstallationInput,
	): void {
		return this.subAgents.upsert(projectId, agentId, installation);
	}

	getSubAgents(projectId: string): InstalledSubAgent[] {
		return this.subAgents.getAll(projectId);
	}

	removeSubAgent(projectId: string, agentId: string): void {
		return this.subAgents.remove(projectId, agentId);
	}

	removeSubAgentInstallation(
		projectId: string,
		agentId: string,
		removal: SubAgentInstallationRemoval,
	): void {
		return this.subAgents.removeInstallation(projectId, agentId, removal);
	}

	setProjectCapabilities(projectId: string, capabilitiesJson: string): void {
		return this.projects.setCapabilities(projectId, capabilitiesJson);
	}

	getProjectCapabilities(projectId: string): string | null {
		return this.projects.getCapabilities(projectId);
	}

	// Variable operations
	setVariable(projectId: string, key: string, value: string): void {
		return this.variables.set(projectId, key, value);
	}

	getVariable(projectId: string, key: string): string | null {
		return this.variables.get(projectId, key);
	}

	getAllVariables(projectId: string): Record<string, string> {
		return this.variables.getAll(projectId);
	}

	deleteVariable(projectId: string, key: string): void {
		return this.variables.delete(projectId, key);
	}

	// Managed files operations
	addManagedFile(projectId: string, filePath: string): void {
		return this.managedFiles.add(projectId, filePath);
	}

	getManagedFiles(projectId: string): string[] {
		return this.managedFiles.getAll(projectId);
	}

	removeManagedFile(projectId: string, filePath: string): void {
		return this.managedFiles.remove(projectId, filePath);
	}

	clearManagedFiles(projectId: string): void {
		return this.managedFiles.clear(projectId);
	}

	// Managed instruction targets (nested / isolated instruction files)
	addManagedInstructionTarget(projectId: string, filePath: string): void {
		return this.managedInstructionTargets.add(projectId, filePath);
	}

	getManagedInstructionTargets(projectId: string): string[] {
		return this.managedInstructionTargets.getAll(projectId);
	}

	removeManagedInstructionTarget(projectId: string, filePath: string): void {
		return this.managedInstructionTargets.remove(projectId, filePath);
	}

	// Managed hooks operations
	upsertManagedHook(input: Omit<ManagedHookRow, "createdAt">): void {
		return this.managedHooks.upsert(input);
	}

	getManagedHooks(projectId: string): ManagedHookRow[] {
		return this.managedHooks.getAll(projectId);
	}

	removeManagedHook(
		projectId: string,
		providerId: string,
		hookId: string,
	): void {
		return this.managedHooks.remove(projectId, providerId, hookId);
	}

	clearManagedHooks(projectId: string): void {
		return this.managedHooks.clear(projectId);
	}

	// Tool init state operations
	setToolInitialized(
		projectId: string,
		toolId: string,
		error: string | null = null,
	): void {
		return this.toolInitState.setInitialized(projectId, toolId, error);
	}

	getToolInitState(projectId: string, toolId: string): ToolInitState | null {
		return this.toolInitState.get(projectId, toolId);
	}

	// MCP subprocess operations
	upsertMCPSubprocess(
		subprocess: Omit<MCPSubprocess, "started_at" | "last_health_check"> &
			Partial<Pick<MCPSubprocess, "started_at" | "last_health_check">>,
	): void {
		return this.mcpSubprocesses.upsert(subprocess);
	}

	getMCPSubprocess(id: string): MCPSubprocess | null {
		return this.mcpSubprocesses.get(id);
	}

	getMCPSubprocessByHash(hash: string): MCPSubprocess | null {
		return this.mcpSubprocesses.getByHash(hash);
	}

	getAllMCPSubprocesses(): MCPSubprocess[] {
		return this.mcpSubprocesses.getAll();
	}

	deleteMCPSubprocess(id: string): void {
		return this.mcpSubprocesses.delete(id);
	}

	// Session operations
	createSession(sessionId: string, projectId: string): void {
		return this.sessions.create(sessionId, projectId);
	}

	getSession(sessionId: string): Session | null {
		return this.sessions.get(sessionId);
	}

	updateSessionActivity(sessionId: string): void {
		return this.sessions.updateActivity(sessionId);
	}

	updateSessionSkills(sessionId: string, skillIds: string[]): void {
		return this.sessions.updateSkills(sessionId, skillIds);
	}

	deleteSession(sessionId: string): void {
		return this.sessions.delete(sessionId);
	}

	deleteExpiredSessions(timeoutMinutes: number): void {
		return this.sessions.deleteExpired(timeoutMinutes);
	}

	// OAuth2 token operations
	getOAuthToken(projectId: string, serverId: string): OAuthTokenRow | null {
		return this.oauthTokens.get(projectId, serverId);
	}

	setOAuthToken(
		projectId: string,
		serverId: string,
		tokenData: {
			access_token: string;
			refresh_token?: string;
			token_type?: string;
			expires_at?: number;
			scope?: string;
			target?: OAuthTokenTarget;
		},
	): void {
		return this.oauthTokens.set(projectId, serverId, tokenData);
	}

	setMissingOAuthTokenTarget(id: number, target: OAuthTokenTarget): void {
		return this.oauthTokens.setMissingTarget(id, target);
	}

	deleteOAuthToken(projectId: string, serverId: string): void {
		return this.oauthTokens.delete(projectId, serverId);
	}

	getAllOAuthTokens(projectId: string): OAuthTokenRow[] {
		return this.oauthTokens.getAll(projectId);
	}

	// OAuth2 flow state operations
	storeFlowState(
		state: string,
		projectId: string,
		serverId: string,
		codeVerifier: string,
		redirectUri: string,
		clientId?: string,
	): void {
		return this.oauthFlowState.store(
			state,
			projectId,
			serverId,
			codeVerifier,
			redirectUri,
			clientId,
		);
	}

	getFlowState(state: string): OAuthFlowStateRow | null {
		return this.oauthFlowState.get(state);
	}

	deleteFlowState(state: string): void {
		return this.oauthFlowState.delete(state);
	}

	deleteExpiredFlowStates(timeoutMinutes: number = 10): void {
		return this.oauthFlowState.deleteExpired(timeoutMinutes);
	}

	// Git integration operations
	getGitIntegration(
		platform: string,
		host: string | null = null,
	): GitIntegration | null {
		return this.gitIntegrations.get(platform, host);
	}

	setGitIntegration(
		platform: "github" | "gitlab" | "github-enterprise" | "gitlab-self-managed",
		tokenData: {
			host?: string | null;
			access_token: string;
			refresh_token?: string | null;
			token_type?: string;
			expires_at?: number | null;
		},
	): void {
		return this.gitIntegrations.set(platform, tokenData);
	}

	deleteGitIntegration(platform: string, host: string | null = null): void {
		return this.gitIntegrations.delete(platform, host);
	}

	getAllGitIntegrations(): GitIntegration[] {
		return this.gitIntegrations.getAll();
	}

	// Convenience methods for CLI git client (uses provider string format like "github.com" or "gitlab.com")
	getGitOAuthToken(provider: string): GitIntegration | null {
		return this.gitIntegrations.getOAuthToken(provider);
	}

	setGitOAuthToken(
		provider: string,
		tokenData: {
			access_token: string;
			refresh_token?: string | null;
			token_type?: string;
			expires_at?: number | null;
		},
	): void {
		return this.gitIntegrations.setOAuthToken(provider, tokenData);
	}

	getAllGitOAuthTokens(): Array<GitIntegration & { provider: string }> {
		return this.gitIntegrations.getAllOAuthTokens();
	}

	// Registry operations
	listRegistries(): RegistryRecord[] {
		return this.registries.list();
	}

	getRegistry(slug: string): RegistryRecord | null {
		return this.registries.get(slug);
	}

	upsertRegistry(input: RegistryUpsertInput): RegistryRecord {
		return this.registries.upsert(input);
	}

	setRegistryStatus(
		slug: string,
		status: RegistryStatus,
		lastError: string | null = null,
	): void {
		return this.registries.setStatus(slug, status, lastError);
	}

	setRegistryEnabled(slug: string, enabled: boolean): void {
		return this.registries.setEnabled(slug, enabled);
	}

	deleteRegistry(slug: string): void {
		return this.registries.delete(slug);
	}

	// Generic kv-style flags persisted in the `meta` table.
	getMeta(key: string): string | null {
		const row = this.db
			.query("SELECT value FROM meta WHERE key = ?")
			.get(key) as { value: string } | null;
		return row?.value ?? null;
	}

	setMeta(key: string, value: string): void {
		this.db.run(
			`INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			[key, value],
		);
	}

	// Tool-call activity (project page live feed)
	insertToolCall(row: ToolCallInsert): ToolCallRecord {
		return this.toolCalls.insert(row);
	}

	finishToolCall(id: string, update: ToolCallFinish): ToolCallRecord | null {
		return this.toolCalls.finish(id, update);
	}

	getToolCall(id: string): ToolCallRecord | null {
		return this.toolCalls.get(id);
	}

	findLatestActivityCorrelation(
		projectId: string,
		withinMs?: number,
	): ActivityCorrelationLookup | null {
		return this.toolCalls.findLatestCorrelation(projectId, withinMs);
	}

	listToolCalls(
		projectId: string,
		options: ToolCallListOptions | number = {},
	): ToolCallListResult {
		const opts =
			typeof options === "number" ? { limit: options } : (options ?? {});
		return this.toolCalls.listRecent(projectId, opts);
	}

	getToolCallStats(projectId: string, sinceMs?: number): ToolCallStats {
		return this.toolCalls.stats(projectId, sinceMs);
	}

	close(): void {
		this.db.close();
	}
}
