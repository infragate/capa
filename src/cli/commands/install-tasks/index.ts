import type { Task } from '../../ui';
import type { RequiredCommand } from '../../../types/capabilities';
import type { InstallCtx } from './context';

import { verifyPrerequisitesTask } from './verify-prerequisites';
import { validateInstallPathsTask } from './validate-install-paths';
import { resolvePluginsTask } from './resolve-plugins';
import { validatePluginConfigTask } from './validate-plugin-config';
import { loadEnvTask } from './load-env';
import { checkRemovedSkillsTask } from './check-removed-skills';
import { installSkillsTask } from './install-skills';
import { writeLockfileTask } from './write-lockfile';
import { configureInstructionContextTask } from './configure-instruction-context';
import { installAgentInstructionsTask } from './install-agent-instructions';
import { pruneOrphanRulesTask } from './prune-orphan-rules';
import { installRulesTask } from './install-rules';
import { configureToolsTask } from './configure-tools';
import { registerMcpServerTask } from './register-mcp-server';
import { installSubagentsTask } from './install-subagents';
import { validateSubagentRefsTask } from './validate-subagent-refs';
import { pruneOrphanHooksTask } from './prune-orphan-hooks';
import { installHooksTask } from './install-hooks';
import { installSystemActivityHooksTask } from './install-system-activity-hooks';
import { openCredentialSetupTask } from './open-credential-setup';

export type { ConfigureFn, InstallCtx, InstallOptions, GetRepoSnapshotFn, SkillInstallOutcome } from './context';

export function buildInstallTasks(
  reqCmds?: RequiredCommand[],
  opts?: {
    skipPrerequisites?: boolean;
    skipCredentialOpen?: boolean;
    /** Skip OAuth detection and tool validation (nothing they depend on changed). */
    skipConfigure?: boolean;
    noProjectWrites?: boolean;
  },
): Task<InstallCtx>[] {
  const tasks: Task<InstallCtx>[] = [];

  if (!opts?.skipPrerequisites && reqCmds && reqCmds.length > 0) {
    tasks.push(verifyPrerequisitesTask(reqCmds));
  }

  if (opts?.noProjectWrites) {
    tasks.push(
      resolvePluginsTask(),
      validatePluginConfigTask(),
      loadEnvTask(),
      ...(opts.skipConfigure ? [] : [configureToolsTask()]),
    );
    return tasks;
  }

  tasks.push(
    resolvePluginsTask(),
    validatePluginConfigTask(),
    validateInstallPathsTask(),
    loadEnvTask(),
    checkRemovedSkillsTask(),
    installSkillsTask(),
    configureInstructionContextTask(),
    writeLockfileTask(),
    installAgentInstructionsTask(),
    pruneOrphanRulesTask(),
    installRulesTask(),
    ...(opts?.skipConfigure ? [] : [configureToolsTask()]),
    registerMcpServerTask(),
    validateSubagentRefsTask(),
    installSubagentsTask(),
    pruneOrphanHooksTask(),
    installHooksTask(),
    // Hook pins are resolved by install-hooks, after the first write, so save
    // them too (otherwise a new or upgraded hook's pin never reaches disk).
    writeLockfileTask('Writing hook pins'),
    installSystemActivityHooksTask(),
    openCredentialSetupTask({ skipOpen: !!opts?.skipCredentialOpen }),
  );

  return tasks;
}
