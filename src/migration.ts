import { isAgentTarget, type AgentTarget } from './targets';

/**
 * Pure legacy-settings migration decision logic (no `vscode` import so it can
 * be unit-tested directly in plain Node).
 *
 * Inspects mirror the shape returned by `vscode.WorkspaceConfiguration.inspect`:
 * a setting is "explicitly configured" only when one of globalValue,
 * workspaceValue or workspaceFolderValue is defined.
 */
export interface InspectLike<T = unknown> {
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

export type ConfigWriteLevel = 'global' | 'workspace' | 'workspaceFolder';

export interface LegacyMigrationInput {
  newAgentTarget?: InspectLike<unknown>;
  legacyAgentTarget?: InspectLike<unknown>;
  legacySendToTui?: InspectLike<unknown>;
  newCopyToClipboard?: InspectLike<unknown>;
  legacyCopyToClipboard?: InspectLike<unknown>;
}

export interface LegacyMigrationPlan {
  agentTarget?: { value: AgentTarget; level: ConfigWriteLevel };
  copyToClipboard?: { value: boolean; level: ConfigWriteLevel };
}

function hasExplicit(inspected?: InspectLike<unknown>): boolean {
  if (!inspected) return false;
  return inspected.globalValue !== undefined
    || inspected.workspaceValue !== undefined
    || inspected.workspaceFolderValue !== undefined;
}

/**
 * Legacy writes from the old panel and settings UI were Global-scoped; prefer a
 * Global value when present, then Workspace, then WorkspaceFolder.
 */
function explicitLevel(inspected: InspectLike<unknown>): ConfigWriteLevel {
  if (inspected.globalValue !== undefined) return 'global';
  if (inspected.workspaceValue !== undefined) return 'workspace';
  return 'workspaceFolder';
}

function valueAtLevel(inspected: InspectLike<unknown>, level: ConfigWriteLevel): unknown {
  if (level === 'global') return inspected.globalValue;
  if (level === 'workspace') return inspected.workspaceValue;
  return inspected.workspaceFolderValue;
}

export function computeLegacyTargetMigration(input: LegacyMigrationInput): LegacyMigrationPlan {
  const plan: LegacyMigrationPlan = {};

  if (!hasExplicit(input.newAgentTarget)) {
    const legacyTarget = input.legacyAgentTarget;
    if (legacyTarget && hasExplicit(legacyTarget)) {
      const level = explicitLevel(legacyTarget);
      const value = valueAtLevel(legacyTarget, level);
      if (isAgentTarget(value)) {
        plan.agentTarget = { value, level };
      }
    }
    // If legacy agentTarget was explicitly invalid/unset, fall back to sendToTui=false -> none.
    if (!plan.agentTarget && input.legacySendToTui) {
      const sendToTui = input.legacySendToTui;
      for (const level of ['global', 'workspace', 'workspaceFolder'] as const) {
        if (valueAtLevel(sendToTui, level) === false) {
          plan.agentTarget = { value: 'none', level };
          break;
        }
      }
    }
  }

  if (!hasExplicit(input.newCopyToClipboard) && input.legacyCopyToClipboard) {
    const legacyCopy = input.legacyCopyToClipboard;
    for (const level of ['global', 'workspace', 'workspaceFolder'] as const) {
      const value = valueAtLevel(legacyCopy, level);
      if (typeof value === 'boolean') {
        plan.copyToClipboard = { value, level };
        break;
      }
    }
  }

  return plan;
}
