import { readFileSync } from 'fs';
import type { Task } from '../../ui';
import { registerMCPServer, unregisterMCPServer } from '../../utils/mcp-client-manager';
import { needsCapaMcpEntry } from '../../../shared/server-tool-exposure';
import type { InstallCtx } from './context';
import { getProvider } from '../../../shared/providers';
import { getMcpConfigPath } from '../../../shared/providers/handlers';

/** Each provider's MCP config text (null when absent), keyed by display name. */
function readMcpConfigs(projectPath: string, providers: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const id of providers) {
    const provider = getProvider(id);
    if (!provider?.mcp) continue;
    let text: string | null = null;
    try {
      text = readFileSync(getMcpConfigPath(provider, projectPath), 'utf8');
    } catch {}
    out.set(provider.displayName, text);
  }
  return out;
}

export function registerMcpServerTask(): Task<InstallCtx> {
  return {
    title: 'Registering MCP server',
    task: async (ctx, task) => {
      const providers = ctx.capabilitiesToUse.providers ?? ctx.resolvedProviders;
      const toolExposure = ctx.capabilitiesToUse.options?.toolExposure;

      // `toolExposure: 'none'` is an explicit opt-out from MCP wiring — the
      // agent is expected to discover/run tools via `capa sh` instead. We
      // still call `unregisterMCPServer` to clean up any entry left behind
      // by a previous install under a different mode.
      if (toolExposure === 'none') {
        await unregisterMCPServer(ctx.projectPath, ctx.projectId, providers);
        task.title = 'MCP registration skipped (toolExposure: none)';
        return;
      }

      if (needsCapaMcpEntry(ctx.capabilitiesToUse)) {
        const before = readMcpConfigs(ctx.projectPath, providers);
        await registerMCPServer(ctx.projectPath, ctx.projectId, ctx.mcpUrl, providers);
        const after = readMcpConfigs(ctx.projectPath, providers);
        // Editors read their MCP config at startup: say which ones changed.
        ctx.mcpConfigChanged = [...after.keys()].filter((name) => after.get(name) !== before.get(name));
      } else {
        await unregisterMCPServer(ctx.projectPath, ctx.projectId, providers);
      }
    },
  };
}
