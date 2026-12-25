import { hasScope, type McpScope } from '../auth/tokens.js';

const READ_ONLY_HUB_TOOLS = new Set([
  'hub_list_teams',
  'hub_list_projects',
  'hub_list_files',
  'hub_open_file',
  'hub_share_file',
]);

const READ_ONLY_FIGCRAFT_TOOLS = new Set([
  'inspect_document',
  'get_node',
  'screenshot',
  'export',
  'list_commands',
  'wait_for_changes',
  'run_command',
]);

const READ_ONLY_FIGCRAFT_COMMANDS = new Set([
  // Comments
  'comment.list',
  'comment.people',
  'comment.link',
  'comment.prompt',
  // Design review / audit
  'design.audit',
  'design.rules',
  'design.assert',
  // Collaboration & presence
  'collab.join',
  'collab.peers',
  'collab.leave',
  'collab.diff',
  'collab.serverInfo',
  // Version history (read-only)
  'version.list',
  'version.compare',
  'version.preview',
  'version.exitPreview',
  // Branches (read-only)
  'branch.list',
  'branch.review',
  // Variables / tokens (read-only)
  'variable.list',
  'variable.export',
  'variable.suggest',
  // Local styles (read-only)
  'style.list',
  // Local components (read-only)
  'component.list',
  'component.properties',
  'component.map',
  // Prototype & document metadata (read-only)
  'proto.link',
  'doc.list',
  'file.fontReport',
]);

export function isToolVisibleForScopes(toolName: string, scopes: McpScope[]): boolean {
  if (hasScope(scopes, 'designs:write')) return true;
  return READ_ONLY_HUB_TOOLS.has(toolName) || READ_ONLY_FIGCRAFT_TOOLS.has(toolName);
}

export function assertToolCallAllowed(
  toolName: string,
  args: Record<string, unknown> | undefined,
  scopes: McpScope[]
): { allowed: true } | { allowed: false; reason: string } {
  if (hasScope(scopes, 'designs:write')) {
    return { allowed: true };
  }

  if (READ_ONLY_HUB_TOOLS.has(toolName)) {
    if (toolName === 'hub_open_file' && args?.access && args.access !== 'view') {
      return {
        allowed: false,
        reason: `O token possui apenas escopo designs:read; não é permitido abrir arquivo em modo "${String(args.access)}".`,
      };
    }
    if (toolName === 'hub_share_file' && args?.access && args.access !== 'view') {
      return {
        allowed: false,
        reason: `O token possui apenas escopo designs:read; não é permitido compartilhar com acesso "${String(args.access)}".`,
      };
    }
    return { allowed: true };
  }

  if (!READ_ONLY_FIGCRAFT_TOOLS.has(toolName)) {
    return {
      allowed: false,
      reason: `A ferramenta "${toolName}" exige escopo designs:write.`,
    };
  }

  if (toolName === 'run_command') {
    const cmd = typeof args?.command === 'string' ? args.command : '';
    if (!cmd || !READ_ONLY_FIGCRAFT_COMMANDS.has(cmd)) {
      return {
        allowed: false,
        reason: `O comando "${cmd || '(desconhecido)'}" exige escopo designs:write.`,
      };
    }
  }

  return { allowed: true };
}
