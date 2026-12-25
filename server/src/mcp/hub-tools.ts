import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  canEditFiles,
  generateId,
  getTeamMemberRole,
  roleToFigcraftAccess,
  type AuthUser,
} from '../auth/service.js';
import { hasScope, type McpScope } from '../auth/tokens.js';
import type { HubConfig } from '../config.js';
import type { FigcraftAccess, FigcraftBridge } from '../figcraft/bridge.js';
import type { McpSession } from './session-manager.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const HUB_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'hub_list_teams',
    description: 'Lista os times do FigCraft Hub aos quais o usuário autenticado pertence.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_projects',
    description: 'Lista os projetos de um time (ou de todos os times acessíveis) no FigCraft Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'ID opcional do time para filtrar projetos.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_files',
    description: 'Lista os arquivos de design (.figcraft) acessíveis no FigCraft Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'ID opcional do time.' },
        projectId: { type: 'string', description: 'ID opcional do projeto.' },
        includeArchived: { type: 'boolean', description: 'Incluir arquivos arquivados (padrão: false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_open_file',
    description:
      'Abre um arquivo do FigCraft Hub na sessão headless atual usando link efêmero (respeitando RBAC e escopos do token). Após chamar esta tool, use inspect_document, get_node, screenshot, etc.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'ID do arquivo no FigCraft Hub (obtido via hub_list_files).' },
        access: {
          type: 'string',
          enum: ['view', 'edit'],
          description: 'Modo desejado (padrão: view; edit requer escopo designs:write e permissão de edição no time).',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_publish_file',
    description:
      'Salva o documento aberto na sessão headless atual e publica como um novo arquivo no projeto escolhido do FigCraft Hub. Requer escopo designs:write.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'ID do projeto de destino no FigCraft Hub.' },
        name: { type: 'string', description: 'Nome do novo arquivo no Hub.' },
      },
      required: ['projectId', 'name'],
      additionalProperties: false,
    },
  },
];

export function isHubTool(name: string): boolean {
  return HUB_TOOL_DEFINITIONS.some((t) => t.name === name);
}

function okResult(data: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function extractUpstreamError(res: { error?: { message: string }; result?: unknown }): string | null {
  if (res.error) return res.error.message;
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  if (result?.isError) {
    const firstText = result.content?.find((item) => typeof item.text === 'string')?.text;
    return firstText || 'Erro retornado pela ferramenta do FigCraft';
  }
  return null;
}

export async function executeHubTool(params: {
  name: string;
  args: Record<string, unknown>;
  user: AuthUser;
  scopes: McpScope[];
  db: Database.Database;
  config: HubConfig;
  bridge: FigcraftBridge;
  session: McpSession;
}) {
  const { name, args, user, scopes, db, config, bridge, session } = params;

  if (name === 'hub_list_teams') {
    const teams = db
      .prepare(
        `SELECT t.id, t.name, t.slug, tm.role, t.created_at AS createdAt
         FROM team_members tm
         JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = ?
         ORDER BY t.name ASC`
      )
      .all(user.id);
    return okResult({ teams });
  }

  if (name === 'hub_list_projects') {
    const teamId = typeof args.teamId === 'string' ? args.teamId : null;
    if (teamId) {
      const role = getTeamMemberRole(db, teamId, user.id);
      if (!role) return errorResult('Você não tem acesso a este time.');
      const projects = db
        .prepare(
          `SELECT id, team_id AS teamId, name, description, updated_at AS updatedAt
           FROM projects
           WHERE team_id = ?
           ORDER BY name ASC`
        )
        .all(teamId);
      return okResult({ projects });
    }

    const projects = db
      .prepare(
        `SELECT p.id, p.team_id AS teamId, t.name AS teamName, p.name, p.description, p.updated_at AS updatedAt
         FROM projects p
         JOIN teams t ON t.id = p.team_id
         JOIN team_members tm ON tm.team_id = p.team_id
         WHERE tm.user_id = ?
         ORDER BY t.name ASC, p.name ASC`
      )
      .all(user.id);
    return okResult({ projects });
  }

  if (name === 'hub_list_files') {
    const teamId = typeof args.teamId === 'string' ? args.teamId : null;
    const projectId = typeof args.projectId === 'string' ? args.projectId : null;
    const includeArchived = Boolean(args.includeArchived);

    const conditions = ['tm.user_id = ?', 'f.deleted_at IS NULL'];
    const bindings: unknown[] = [user.id];

    if (!includeArchived) {
      conditions.push('f.archived_at IS NULL');
    }
    if (teamId) {
      conditions.push('f.team_id = ?');
      bindings.push(teamId);
    }
    if (projectId) {
      conditions.push('f.project_id = ?');
      bindings.push(projectId);
    }

    const files = db
      .prepare(
        `SELECT f.id, f.name, f.project_id AS projectId, p.name AS projectName,
                f.team_id AS teamId, t.name AS teamName, f.updated_at AS updatedAt,
                f.archived_at AS archivedAt
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN teams t ON t.id = f.team_id
         JOIN team_members tm ON tm.team_id = f.team_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY f.updated_at DESC
         LIMIT 200`
      )
      .all(...bindings) as Array<Record<string, unknown>>;

    return okResult({
      files: files.map((f) => ({
        ...f,
        editorUrl: `${config.publicUrl}/editor/${encodeURIComponent(String(f.id))}`,
      })),
    });
  }

  if (name === 'hub_open_file') {
    const fileId = typeof args.fileId === 'string' ? args.fileId.trim() : '';
    if (!fileId) return errorResult('Parâmetro obrigatório: fileId');

    const file = db
      .prepare(
        `SELECT f.id, f.name, f.figcraft_file_id, f.team_id, f.project_id, f.deleted_at
         FROM files f
         WHERE f.id = ?`
      )
      .get(fileId) as
      | {
          id: string;
          name: string;
          figcraft_file_id: string;
          team_id: string;
          project_id: string;
          deleted_at: string | null;
        }
      | undefined;

    if (!file || file.deleted_at) {
      return errorResult('Arquivo não encontrado ou está na lixeira.');
    }

    const role = getTeamMemberRole(db, file.team_id, user.id);
    if (!role) {
      return errorResult('Sem permissão para acessar este arquivo.');
    }

    const requestedAccess = args.access === 'edit' ? 'edit' : 'view';
    const maxRoleAccess = roleToFigcraftAccess(role);
    const tokenCanWrite = hasScope(scopes, 'designs:write');

    if (requestedAccess === 'edit' && (!tokenCanWrite || !canEditFiles(role))) {
      return errorResult('Permissão insuficiente para abrir em modo edit (verifique o escopo designs:write e seu papel no time).');
    }

    const effectiveAccess: FigcraftAccess =
      requestedAccess === 'edit' && tokenCanWrite && maxRoleAccess === 'edit' ? 'edit' : 'view';

    const expiresIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const link = await bridge.createLink({
      figcraftFileId: file.figcraft_file_id,
      access: effectiveAccess,
      label: `mcp:${user.email.slice(0, 40)}`,
      expiresIso,
    });

    db.prepare(
      `INSERT INTO active_links (id, file_id, figcraft_file_id, figcraft_link_id, user_id, access, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(generateId(), file.id, file.figcraft_file_id, link.linkId, user.id, effectiveAccess, expiresIso, new Date().toISOString());

    const joinRes = await session.upstream.send('tools/call', {
      name: 'run_command',
      arguments: {
        command: 'collab.join',
        params: { link: link.joinUrl },
      },
    });

    const joinError = extractUpstreamError(joinRes);
    if (joinError) {
      return errorResult(`Falha ao abrir arquivo na sessão headless: ${joinError}`);
    }

    return okResult({
      opened: true,
      file: {
        id: file.id,
        name: file.name,
        projectId: file.project_id,
        teamId: file.team_id,
        editorUrl: `${config.publicUrl}/editor/${encodeURIComponent(file.id)}`,
      },
      access: effectiveAccess,
      expiresAt: expiresIso,
    });
  }

  if (name === 'hub_publish_file') {
    if (!hasScope(scopes, 'designs:write')) {
      return errorResult('Publicação exige escopo designs:write.');
    }

    const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
    const fileName = typeof args.name === 'string' ? args.name.trim() : '';
    if (!projectId || !fileName) {
      return errorResult('Parâmetros obrigatórios: projectId e name.');
    }

    const project = db
      .prepare('SELECT id, team_id FROM projects WHERE id = ?')
      .get(projectId) as { id: string; team_id: string } | undefined;

    if (!project) {
      return errorResult('Projeto não encontrado.');
    }

    const role = getTeamMemberRole(db, project.team_id, user.id);
    if (!canEditFiles(role)) {
      return errorResult('Sem permissão de escrita neste projeto.');
    }

    const outPath = path.join(session.sandboxDir, `publish-${Date.now()}.figcraft`);
    const saveRes = await session.upstream.send('tools/call', {
      name: 'save_file',
      arguments: {
        path: outPath,
      },
    });

    const saveError = extractUpstreamError(saveRes);
    if (saveError) {
      return errorResult(`Falha ao salvar documento da sessão headless: ${saveError}`);
    }

    let bytes: Buffer;
    try {
      bytes = await fs.readFile(outPath);
    } catch {
      return errorResult('Não foi possível ler o arquivo .figcraft salvo no sandbox da sessão.');
    } finally {
      await fs.unlink(outPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code !== 'ENOENT') {
          process.stderr.write(`[figcraft-mcp] failed to remove temp publish file ${outPath}: ${err.message}\n`);
        }
      });
    }

    const added = await bridge.addArchiveFile(fileName, bytes);
    const id = generateId();
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO files (id, project_id, team_id, name, figcraft_file_id, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, project.id, project.team_id, fileName, added.figcraftFileId, user.id, user.id, nowIso, nowIso);

    return okResult({
      published: true,
      file: {
        id,
        name: fileName,
        projectId: project.id,
        teamId: project.team_id,
        editorUrl: `${config.publicUrl}/editor/${encodeURIComponent(id)}`,
      },
    });
  }

  return errorResult(`Tool do Hub desconhecida: ${name}`);
}
