import { trustStdioServers } from '../../../shared/stdio-allowlist';
import type { Task, TaskWrapper } from '../../ui';
import { localApiHeaders } from '../../utils/local-api';
import type { ConfigureFn, InstallCtx } from './context';
import { getUnexposedToolIds } from './helpers/tool-warnings';
import { raiseInstallError, shouldStopOnInstallError } from './install-error-policy';

export function configureToolsTask(): Task<InstallCtx> {
  return {
    title: 'Configuring tools',
    task: async (ctx, task) => {
      const tools = ctx.capabilitiesToUse.tools ?? [];
      const mcpTools = tools.filter((t) => t.type === 'mcp');
      const cmdTools = tools.filter((t) => t.type === 'command');
      const mcpServerIds = new Set<string>();
      for (const t of mcpTools) {
        const def = t.def as { server?: string };
        if (def.server) {
          mcpServerIds.add(def.server.startsWith('@') ? def.server.slice(1) : def.server);
        }
      }

      if (tools.length === 0) {
        task.output = 'no tools configured';
      } else {
        const parts: string[] = [];
        if (mcpTools.length > 0) {
          parts.push(
            `${mcpTools.length} MCP tool${mcpTools.length === 1 ? '' : 's'} across ` +
              `${mcpServerIds.size} server${mcpServerIds.size === 1 ? '' : 's'}`,
          );
        }
        if (cmdTools.length > 0) {
          parts.push(`${cmdTools.length} command tool${cmdTools.length === 1 ? '' : 's'}`);
        }
        task.output = `validating ${parts.join(' + ')}…`;
      }

      trustStdioServers(ctx.projectId, ctx.capabilitiesToUse.servers ?? []);

      // The server runs configure in-process; the CLI asks it over HTTP.
      const configure = ctx.configure ?? httpConfigure(ctx.serverStatus.url, ctx.projectId);
      try {
        ctx.configureResult = await configure(
          {
            ...ctx.capabilitiesToUse,
            // Wrap installs write Claude/etc. only into the shadow workspace;
            // configure must keep the identity project's authored providers.
            providers: ctx.configureProviders,
          },
          configureProgress(task),
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        raiseInstallError(ctx, message);
        return;
      }

      const result = ctx.configureResult as {
        exposeWarnings?: string[];
        toolValidation?: Array<{
          toolId: string;
          success: boolean;
          pendingAuth?: boolean;
          serverId?: string;
          remoteTool?: string;
          error?: string;
        }>;
      };

      // Servers with an `expose` policy: a typo'd tool name or an empty
      // tool list is a warning, not a failed install.
      for (const warning of result.exposeWarnings ?? []) {
        ctx.warnings.push(warning);
      }

      if (result.toolValidation && result.toolValidation.length > 0) {
        const successful = result.toolValidation.filter((t) => t.success && !t.pendingAuth);
        const failed = result.toolValidation.filter((t) => !t.success && !t.pendingAuth);
        const pendingAuth = result.toolValidation.filter((t) => t.pendingAuth);

        const breakdown: string[] = [];
        if (successful.length > 0) {
          breakdown.push(`✓ ${successful.length} validated`);
        }
        if (pendingAuth.length > 0) {
          const pendingServers = new Set<string>();
          for (const t of pendingAuth) {
            if (t.serverId) pendingServers.add(`@${t.serverId}`);
          }
          const suffix =
            pendingServers.size > 0 ? ` (${[...pendingServers].sort().join(', ')})` : '';
          breakdown.push(`⏳ ${pendingAuth.length} pending credentials${suffix}`);
        }
        if (failed.length > 0) {
          breakdown.push(`✗ ${failed.length} failed`);
        }
        task.output = breakdown.join(' · ');

        if (failed.length > 0) {
          const lines: string[] = [];
          lines.push(
            `${failed.length} of ${result.toolValidation.length} tool(s) failed validation:`,
          );
          for (const t of failed) {
            lines.push(`  • ${t.toolId}`);
            if (t.serverId && t.remoteTool) {
              lines.push(`      upstream tool "${t.remoteTool}" not found on server "@${t.serverId}"`);
            }
            if (t.error) lines.push(`      ${t.error}`);
          }
          lines.push('  Tip: check that tool names match what the MCP server provides,');
          lines.push('  server IDs are correct (e.g. "@server-name"), and that the MCP');
          lines.push('  servers are reachable.');
          ctx.failed += failed.length;
          if (shouldStopOnInstallError(ctx)) {
            ctx.errors.push(lines.join('\n'));
          } else {
            ctx.warnings.push(lines.join('\n'));
          }
          task.title = `Configuring tools — ${failed.length} of ${result.toolValidation.length} tool(s) failed validation`;
        } else if (pendingAuth.length > 0 && pendingAuth.length < result.toolValidation.length) {
          task.title = `Configuring tools — ${successful.length} validated, ${pendingAuth.length} pending credentials`;
        } else if (pendingAuth.length === 0) {
          task.title = `Configuring tools — ${result.toolValidation.length} validated`;
        }
      }

      // The "tool is not required by any skill" check is meaningless under
      // `toolExposure: 'none'` — capa never exposes any tools to MCP clients
      // in that mode by design (the agent invokes them via `capa sh`) — and
      // under `'search'`, where the agent finds tools by keyword and `requires`
      // gates nothing either. Suppress the warning to avoid noise that would
      // push users to "fix" a non-issue.
      const toolExposure = ctx.capabilitiesToUse.options?.toolExposure;
      if (toolExposure !== 'none' && toolExposure !== 'search') {
        const unexposed = getUnexposedToolIds(ctx.capabilitiesToUse);
        if (unexposed.length > 0) {
          ctx.warnings.push(
            `${unexposed.length} tool(s) are not exposed to MCP clients (not required by any skill): ` +
              `${unexposed.sort().join(', ')}. Add them to a skill's \`requires\` list to expose.`,
          );
        }
      }
    },
  };
}

/**
 * The CLI's configure: `POST /api/projects/:id/configure` on the running
 * server, streaming NDJSON progress. Returns the body of the terminal
 * `result` event, the same shape the non-streaming endpoint returns.
 */
export function httpConfigure(serverUrl: string, projectId: string): ConfigureFn {
  return async (capabilities, onProgress) => {
    const response = await fetch(`${serverUrl}/api/projects/${projectId}/configure`, {
      method: 'POST',
      headers: localApiHeaders({
        'Content-Type': 'application/json',
        // Ask the server to stream NDJSON progress so we can render a
        // live "X of Y validated · last-server done" counter instead of
        // a static spinner. The server falls back to a single JSON
        // body if it doesn't support streaming.
        Accept: 'application/x-ndjson, application/json',
      }),
      body: JSON.stringify(capabilities),
    });
    if (!response.ok) {
      throw new Error(`Failed to configure project: ${await response.text()}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/x-ndjson') || !response.body) {
      return (await response.json()) as Record<string, unknown>;
    }
    return consumeConfigureStream(response.body, onProgress);
  };
}

async function consumeConfigureStream(
  body: ReadableStream<Uint8Array>,
  onProgress: (event: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: Record<string, unknown> | null = null;

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (event.type === 'result') {
      const { type: _type, ...rest } = event;
      result = rest;
    } else if (event.type === 'error') {
      throw new Error(typeof event.error === 'string' ? event.error : 'configure failed');
    } else {
      onProgress(event);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      handleLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    handleLine(buffer);
  }

  if (result === null) {
    throw new Error('configure stream ended without a result event');
  }
  return result;
}

/**
 * Turn configure progress events (OAuth2 detection and tool validation
 * fanning out across servers) into a live "X of Y validated" task line.
 */
function configureProgress(task: TaskWrapper): (event: Record<string, unknown>) => void {
  const state = {
    totalOauth2: 0,
    oauth2Done: 0,
    totalTools: 0,
    validated: 0,
    lastServerId: '',
  };
  const fmt = (): string => {
    const parts: string[] = [];
    if (state.totalOauth2 > 0 && state.oauth2Done < state.totalOauth2) {
      parts.push(`OAuth2 ${state.oauth2Done}/${state.totalOauth2}`);
    }
    if (state.totalTools > 0) {
      parts.push(`${state.validated}/${state.totalTools} validated`);
    }
    if (state.lastServerId) {
      parts.push(`${state.lastServerId} ✓`);
    }
    return parts.length > 0 ? parts.join(' · ') : 'validating…';
  };
  const num = (v: unknown, fallback: number) => (typeof v === 'number' ? v : fallback);

  return (event) => {
    switch (event.type) {
      case 'oauth2_init':
        state.totalOauth2 = num(event.totalServers, 0);
        if (state.totalOauth2 > 0) task.output = fmt();
        return;
      case 'oauth2_done':
        state.oauth2Done = num(event.done, state.oauth2Done + 1);
        task.output = fmt();
        return;
      case 'validation_init':
        state.totalTools = num(event.totalTools, 0);
        state.validated = num(event.commandTools, 0);
        task.output = fmt();
        return;
      case 'server_done':
        state.validated = num(event.validated, state.validated);
        state.lastServerId = typeof event.serverId === 'string' ? event.serverId : state.lastServerId;
        task.output = fmt();
        return;
    }
  };
}
