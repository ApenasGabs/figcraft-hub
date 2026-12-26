import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  canEditFiles,
  generateId,
  getAccessibleProjectIdsInTeam,
  getEffectiveProjectRole,
  getHighestProjectRoleInTeam,
  getTeamMemberRole,
  roleToFigcraftAccess,
  type AuthUser,
} from '../auth/service.js';
import { hasScope, type McpScope } from '../auth/tokens.js';
import type { HubConfig } from '../config.js';
import type { FigcraftAccess, FigcraftBridge } from '../figcraft/bridge.js';
import { recycleExpiredLinks, recycleSessionLinks } from '../figcraft/link-cleanup.js';
import type { McpSession } from './session-manager.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const ACCESS_RANK: Record<FigcraftAccess, number> = {
  view: 1,
  comment: 2,
  edit: 3,
};

export const HUB_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'hub_list_teams',
    description: 'Lista os times do FigCraft Hub aos quais o usuário autenticado tem acesso (como membro do time ou convidado de projeto).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'hub_list_projects',
    description: 'Lista os projetos acessíveis no FigCraft Hub (respeitando RBAC de time e de projeto).',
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
    description: 'Lista os arquivos de design (.figcraft) acessíveis no FigCraft Hub, com suporte a busca e ordenação.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'ID opcional do time.' },
        projectId: { type: 'string', description: 'ID opcional do projeto.' },
        search: { type: 'string', description: 'Filtro opcional (busca case-insensitive no nome do arquivo ou do projeto).' },
        sort: {
          type: 'string',
          enum: ['recent', 'oldest', 'name-asc', 'name-desc'],
          description: 'Ordenação dos resultados (padrão: recent).',
        },
        includeArchived: { type: 'boolean', description: 'Incluir arquivos arquivados (padrão: false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_open_file',
    description:
      'Abre um arquivo do FigCraft Hub na sessão headless atual usando link efêmero (respeitando RBAC de time/projeto e escopos do token). Após abrir, use inspect_document, get_node, screenshot e run_command (version.list, branch.list, variable.list, style.list, component.list, comment.list, collab.peers, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'ID do arquivo no FigCraft Hub (obtido via hub_list_files).' },
        access: {
          type: 'string',
          enum: ['view', 'comment', 'edit'],
          description: 'Modo desejado (padrão: view; comment/edit exigem escopo designs:write e permissão compatível no projeto).',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_share_file',
    description:
      'Gera um link de compartilhamento temporário para um arquivo do FigCraft Hub com permissão (view, comment ou edit) e validade configurável (1h a 720h / 30 dias), respeitando o RBAC do usuário e escopo do token.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'ID do arquivo no FigCraft Hub.' },
        access: {
          type: 'string',
          enum: ['view', 'comment', 'edit'],
          description: 'Permissão do link (padrão: view; limitado pelo papel do usuário e escopo do token).',
        },
        expiresInHours: {
          type: 'integer',
          minimum: 1,
          maximum: 720,
          description: 'Validade do link em horas (ex.: 24 = 24h, 168 = 7 dias, 720 = 30 dias; padrão: 168).',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_publish_file',
    description:
      'Salva o documento aberto na sessão headless atual e publica como um novo arquivo no projeto escolhido do FigCraft Hub. Requer escopo designs:write e permissão de edição no projeto.',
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

function normalizeRequestedAccess(raw: unknown): FigcraftAccess {
  if (raw === 'edit') return 'edit';
  if (raw === 'comment') return 'comment';
  return 'view';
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
    const teamMemberRows = db
      .prepare(
        `SELECT t.id, t.name, t.slug, tm.role, t.created_at AS createdAt
         FROM team_members tm
         JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = ?
         ORDER BY t.name ASC`
      )
      .all(user.id) as Array<{ id: string; name: string; slug: string; role: string; createdAt: string }>;

    const seen = new Set(teamMemberRows.map((t) => t.id));
    const result: Array<{ id: string; name: string; slug: string; role: string; projectOnly: boolean; createdAt: string }> =
      teamMemberRows.map((t) => ({ ...t, projectOnly: false }));

    const projectOnlyTeams = db
      .prepare(
        `SELECT DISTINCT t.id, t.name, t.slug, t.created_at AS createdAt
         FROM project_members pm
         JOIN projects p ON p.id = pm.project_id
         JOIN teams t ON t.id = p.team_id
         WHERE pm.user_id = ?
         ORDER BY t.name ASC`
      )
      .all(user.id) as Array<{ id: string; name: string; slug: string; createdAt: string }>;

    for (const t of projectOnlyTeams) {
      if (seen.has(t.id)) continue;
      const role = getHighestProjectRoleInTeam(db, t.id, user.id) || 'viewer';
      result.push({ ...t, role, projectOnly: true });
    }

    return okResult({ teams: result });
  }

  if (name === 'hub_list_projects') {
    const teamId = typeof args.teamId === 'string' ? args.teamId : null;
    if (teamId) {
      const teamRole = getTeamMemberRole(db, teamId, user.id);
      if (teamRole) {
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

      const projectIds = getAccessibleProjectIdsInTeam(db, teamId, user.id);
      if (projectIds.length === 0) {
        return errorResult('Você não tem acesso a este time.');
      }
      const placeholders = projectIds.map(() => '?').join(', ');
      const projects = db
        .prepare(
          `SELECT id, team_id AS teamId, name, description, updated_at AS updatedAt
           FROM projects
           WHERE id IN (${placeholders})
           ORDER BY name ASC`
        )
        .all(...projectIds);
      return okResult({ projects });
    }

    const projects = db
      .prepare(
        `SELECT DISTINCT p.id, p.team_id AS teamId, t.name AS teamName, p.name, p.description, p.updated_at AS updatedAt
         FROM projects p
         JOIN teams t ON t.id = p.team_id
         LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = ?
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
         WHERE tm.user_id IS NOT NULL OR pm.user_id IS NOT NULL
         ORDER BY t.name ASC, p.name ASC`
      )
      .all(user.id, user.id);
    return okResult({ projects });
  }

  if (name === 'hub_list_files') {
    const teamId = typeof args.teamId === 'string' ? args.teamId : null;
    const projectId = typeof args.projectId === 'string' ? args.projectId : null;
    const search = typeof args.search === 'string' ? args.search.trim() : '';
    const sort = typeof args.sort === 'string' ? args.sort : 'recent';
    const includeArchived = Boolean(args.includeArchived);

    const conditions = ['(tm.user_id IS NOT NULL OR pm.user_id IS NOT NULL)', 'f.deleted_at IS NULL'];
    const bindings: unknown[] = [user.id, user.id];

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
    if (search) {
      conditions.push('(LOWER(f.name) LIKE LOWER(?) OR LOWER(p.name) LIKE LOWER(?))');
      const pattern = `%${search}%`;
      bindings.push(pattern, pattern);
    }

    let orderBy = 'f.updated_at DESC';
    if (sort === 'oldest') orderBy = 'f.updated_at ASC';
    else if (sort === 'name-asc') orderBy = 'f.name COLLATE NOCASE ASC';
    else if (sort === 'name-desc') orderBy = 'f.name COLLATE NOCASE DESC';

    const files = db
      .prepare(
        `SELECT DISTINCT f.id, f.name, f.project_id AS projectId, p.name AS projectName,
                f.team_id AS teamId, t.name AS teamName, f.updated_at AS updatedAt,
                f.archived_at AS archivedAt
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN teams t ON t.id = f.team_id
         LEFT JOIN team_members tm ON tm.team_id = f.team_id AND tm.user_id = ?
         LEFT JOIN project_members pm ON pm.project_id = f.project_id AND pm.user_id = ?
         WHERE ${conditions.join(' AND ')}
         ORDER BY ${orderBy}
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

    const role = getEffectiveProjectRole(db, file.project_id, user.id);
    if (!role) {
      return errorResult('Sem permissão para acessar este arquivo.');
    }

    const requestedAccess = normalizeRequestedAccess(args.access);
    const maxRoleAccess = roleToFigcraftAccess(role);
    const tokenCanWrite = hasScope(scopes, 'designs:write');
    const maxTokenAccess: FigcraftAccess = tokenCanWrite ? 'edit' : 'view';

    if (ACCESS_RANK[requestedAccess] > ACCESS_RANK[maxTokenAccess]) {
      return errorResult(
        `Permissão insuficiente no token para abrir em modo "${requestedAccess}" (verifique o escopo designs:write).`
      );
    }
    if (ACCESS_RANK[requestedAccess] > ACCESS_RANK[maxRoleAccess]) {
      return errorResult(
        `Seu papel atual neste projeto ("${role}") não permite abrir em modo "${requestedAccess}" (máximo permitido: "${maxRoleAccess}").`
      );
    }

    await recycleSessionLinks(db, bridge, { fileId: file.id, userId: user.id, purpose: 'mcp' });

    const expiresIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const link = await bridge.createLink({
      figcraftFileId: file.figcraft_file_id,
      access: requestedAccess,
      label: `mcp:${user.email.slice(0, 40)}`,
      expiresIso,
    });

    db.prepare(
      `INSERT INTO active_links (id, file_id, figcraft_file_id, figcraft_link_id, user_id, access, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'mcp', ?, ?)`
    ).run(generateId(), file.id, file.figcraft_file_id, link.linkId, user.id, requestedAccess, expiresIso, new Date().toISOString());
    session.openedLinks.push({ figcraftFileId: file.figcraft_file_id, linkId: link.linkId });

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

    session.activeFileId = file.id;
    session.activeFileAccess = requestedAccess;
    if (requestedAccess === 'edit') {
      db.prepare('UPDATE files SET updated_at = ?, updated_by = ? WHERE id = ?').run(
        new Date().toISOString(),
        user.id,
        file.id
      );
    }

    return okResult({
      opened: true,
      file: {
        id: file.id,
        name: file.name,
        canonicalHubName: file.name,
        projectId: file.project_id,
        teamId: file.team_id,
        editorUrl: `${config.publicUrl}/editor/${encodeURIComponent(file.id)}`,
      },
      role,
      access: requestedAccess,
      expiresAt: expiresIso,
    });
  }

  if (name === 'hub_share_file') {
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

    const role = getEffectiveProjectRole(db, file.project_id, user.id);
    if (!role) {
      return errorResult('Sem permissão para compartilhar este arquivo.');
    }

    const requestedAccess = normalizeRequestedAccess(args.access);
    const maxRoleAccess = roleToFigcraftAccess(role);
    const maxTokenAccess: FigcraftAccess = hasScope(scopes, 'designs:write') ? 'edit' : 'view';

    if (ACCESS_RANK[requestedAccess] > ACCESS_RANK[maxTokenAccess]) {
      return errorResult(
        `Permissão insuficiente no token para gerar link "${requestedAccess}" (escopo designs:write obrigatório).`
      );
    }
    if (ACCESS_RANK[requestedAccess] > ACCESS_RANK[maxRoleAccess]) {
      return errorResult(
        `Seu papel atual neste projeto ("${role}") permite compartilhar até "${maxRoleAccess}".`
      );
    }

    const rawHours = typeof args.expiresInHours === 'number' ? Math.trunc(args.expiresInHours) : 168;
    const expiresInHours = Math.max(1, Math.min(720, Number.isFinite(rawHours) ? rawHours : 168));
    const expiresIso = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();

    await recycleExpiredLinks(db, bridge, file.id);

    const link = await bridge.createLink({
      figcraftFileId: file.figcraft_file_id,
      access: requestedAccess,
      label: `mcp-share:${user.email.slice(0, 34)}`,
      expiresIso,
    });

    db.prepare(
      `INSERT INTO active_links (id, file_id, figcraft_file_id, figcraft_link_id, user_id, access, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'share', ?, ?)`
    ).run(generateId(), file.id, file.figcraft_file_id, link.linkId, user.id, requestedAccess, expiresIso, new Date().toISOString());

    const hubUrl = `${config.publicUrl}/editor/${encodeURIComponent(file.id)}`;
    const shareUrl = `${config.publicUrl}/figcraft/#join=${encodeURIComponent(link.joinUrl)}`;

    return okResult({
      fileId: file.id,
      name: file.name,
      access: requestedAccess,
      expiresInHours,
      expiresAt: expiresIso,
      hubUrl,
      shareUrl,
      joinUrl: link.joinUrl,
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

    const role = getEffectiveProjectRole(db, project.id, user.id);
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
