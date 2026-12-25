import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import {
  canEditFiles,
  generateId,
  getAccessibleProjectIdsInTeam,
  getEffectiveProjectRole,
  getTeamMemberRole,
  roleToFigcraftAccess,
} from '../auth/service.js';
import { recycleExpiredLinks, recycleSessionLinks } from '../figcraft/link-cleanup.js';

const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const SAFE_FILE_ID = /^[a-zA-Z0-9_-]+$/;

function getThumbnailPath(dbPath: string, fileId: string): string | null {
  if (!SAFE_FILE_ID.test(fileId)) return null;
  return path.join(path.dirname(path.resolve(dbPath)), 'thumbnails', `${fileId}.png`);
}

function detectImageMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

const createFileSchema = z.object({
  name: z.string().trim().min(1, 'Nome do arquivo é obrigatório').max(120),
});

const updateFileSchema = z
  .object({
    name: z.string().trim().min(1, 'Nome do arquivo é obrigatório').max(120).optional(),
    projectId: z.string().trim().min(1, 'Projeto inválido').optional(),
    archived: z.boolean().optional(),
  })
  .refine((data) => data.name !== undefined || data.projectId !== undefined || data.archived !== undefined, {
    message: 'Informe ao menos nome, projeto ou arquivamento para atualizar',
  });

const shareFileSchema = z.object({
  access: z.enum(['view', 'comment', 'edit']).default('view'),
  expiresInHours: z.number().int().min(1).max(720).default(168),
});

const ACCESS_RANK: Record<'view' | 'comment' | 'edit', number> = {
  view: 1,
  comment: 2,
  edit: 3,
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_MULTIPART_OVERHEAD_BYTES = 1 * 1024 * 1024; // 1 MB multipart overhead

function isZipArchive(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function createFileRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/teams/:teamId/files/recent', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const isTeamMember = Boolean(getTeamMemberRole(db, teamId, user.id));
    if (isTeamMember) {
      const files = db
        .prepare(
          `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                  f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                  f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
           FROM files f
           JOIN projects p ON p.id = f.project_id
           JOIN users u ON u.id = f.updated_by
           WHERE f.team_id = ? AND f.archived_at IS NULL AND f.deleted_at IS NULL
           ORDER BY f.updated_at DESC
           LIMIT 50`
        )
        .all(teamId);
      return c.json({ files });
    }

    const accessibleProjectIds = getAccessibleProjectIdsInTeam(db, teamId, user.id);
    if (accessibleProjectIds.length === 0) {
      return c.json({ error: 'Sem acesso a este time' }, 403);
    }
    const placeholders = accessibleProjectIds.map(() => '?').join(', ');
    const files = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN users u ON u.id = f.updated_by
         WHERE f.team_id = ? AND f.project_id IN (${placeholders}) AND f.archived_at IS NULL AND f.deleted_at IS NULL
         ORDER BY f.updated_at DESC
         LIMIT 50`
      )
      .all(teamId, ...accessibleProjectIds);

    return c.json({ files });
  });

  app.get('/teams/:teamId/files/archived', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const isTeamMember = Boolean(getTeamMemberRole(db, teamId, user.id));
    if (isTeamMember) {
      const files = db
        .prepare(
          `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                  f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                  f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
           FROM files f
           JOIN projects p ON p.id = f.project_id
           JOIN users u ON u.id = f.updated_by
           WHERE f.team_id = ? AND f.archived_at IS NOT NULL AND f.deleted_at IS NULL
           ORDER BY f.archived_at DESC`
        )
        .all(teamId);
      return c.json({ files });
    }

    const accessibleProjectIds = getAccessibleProjectIdsInTeam(db, teamId, user.id);
    if (accessibleProjectIds.length === 0) {
      return c.json({ error: 'Sem acesso a este time' }, 403);
    }
    const placeholders = accessibleProjectIds.map(() => '?').join(', ');
    const files = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN users u ON u.id = f.updated_by
         WHERE f.team_id = ? AND f.project_id IN (${placeholders}) AND f.archived_at IS NOT NULL AND f.deleted_at IS NULL
         ORDER BY f.archived_at DESC`
      )
      .all(teamId, ...accessibleProjectIds);

    return c.json({ files });
  });

  app.get('/teams/:teamId/files/trash', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const isTeamMember = Boolean(getTeamMemberRole(db, teamId, user.id));
    if (isTeamMember) {
      const files = db
        .prepare(
          `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                  f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                  f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
           FROM files f
           JOIN projects p ON p.id = f.project_id
           JOIN users u ON u.id = f.updated_by
           WHERE f.team_id = ? AND f.deleted_at IS NOT NULL
           ORDER BY f.deleted_at DESC`
        )
        .all(teamId);
      return c.json({ files });
    }

    const accessibleProjectIds = getAccessibleProjectIdsInTeam(db, teamId, user.id);
    if (accessibleProjectIds.length === 0) {
      return c.json({ error: 'Sem acesso a este time' }, 403);
    }
    const placeholders = accessibleProjectIds.map(() => '?').join(', ');
    const files = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId,
                f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN users u ON u.id = f.updated_by
         WHERE f.team_id = ? AND f.project_id IN (${placeholders}) AND f.deleted_at IS NOT NULL
         ORDER BY f.deleted_at DESC`
      )
      .all(teamId, ...accessibleProjectIds);

    return c.json({ files });
  });

  app.get('/projects/:projectId/files', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id, name FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string; name: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!getEffectiveProjectRole(db, projectId, user.id)) {
      return c.json({ error: 'Sem acesso a este projeto' }, 403);
    }

    const files = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, ? as projectName, f.team_id as teamId,
                f.name, f.created_at as createdAt, f.updated_at as updatedAt,
                f.archived_at as archivedAt, f.deleted_at as deletedAt, u.name as updatedByName
         FROM files f
         JOIN users u ON u.id = f.updated_by
         WHERE f.project_id = ? AND f.archived_at IS NULL AND f.deleted_at IS NULL
         ORDER BY f.updated_at DESC`
      )
      .all(project.name, projectId);

    return c.json({ files });
  });

  app.post('/projects/:projectId/files', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const project = db.prepare('SELECT id, team_id, name FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string; name: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canEditFiles(getEffectiveProjectRole(db, projectId, user.id))) {
      return c.json({ error: 'Permissão insuficiente para criar arquivos' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = createFileSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const added = await bridge.addBlankFile(parsed.data.name);
    const id = generateId();
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO files (id, project_id, team_id, name, figcraft_file_id, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, projectId, project.team_id, parsed.data.name, added.figcraftFileId, user.id, user.id, now, now);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);

    return c.json(
      {
        file: {
          id,
          projectId,
          projectName: project.name,
          teamId: project.team_id,
          name: parsed.data.name,
          createdAt: now,
          updatedAt: now,
          updatedByName: user.name,
        },
      },
      201
    );
  });

  app.post('/projects/:projectId/files/upload', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES) {
        return c.json({ error: 'Arquivo maior que o limite permitido (50 MB)' }, 413);
      }
    }

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const project = db.prepare('SELECT id, team_id, name FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string; name: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canEditFiles(getEffectiveProjectRole(db, projectId, user.id))) {
      return c.json({ error: 'Permissão insuficiente para importar arquivos' }, 403);
    }

    const form = await c.req.formData().catch(() => null);
    const uploaded = form?.get('file');
    if (!uploaded || !(uploaded instanceof File)) {
      return c.json({ error: 'Envie um arquivo .figcraft no campo "file"' }, 400);
    }
    if (uploaded.size <= 0 || uploaded.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: 'Arquivo vazio ou maior que 50 MB' }, 413);
    }

    const bytes = new Uint8Array(await uploaded.arrayBuffer());
    if (!isZipArchive(bytes)) {
      return c.json({ error: 'Formato inválido: envie um arquivo .figcraft válido' }, 400);
    }

    const customName = form?.get('name');
    const fileName =
      typeof customName === 'string' && customName.trim()
        ? customName.trim().slice(0, 120)
        : uploaded.name.replace(/\.figcraft$/i, '').slice(0, 120) || 'Design importado';

    const added = await bridge.addArchiveFile(fileName, bytes);
    const id = generateId();
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO files (id, project_id, team_id, name, figcraft_file_id, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, projectId, project.team_id, fileName, added.figcraftFileId, user.id, user.id, now, now);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);

    return c.json(
      {
        file: {
          id,
          projectId,
          projectName: project.name,
          teamId: project.team_id,
          name: fileName,
          createdAt: now,
          updatedAt: now,
          updatedByName: user.name,
        },
      },
      201
    );
  });

  app.get('/files/:fileId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const row = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId, t.name as teamName,
                f.name, f.created_at as createdAt, f.updated_at as updatedAt
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN teams t ON t.id = f.team_id
         WHERE f.id = ?`
      )
      .get(fileId) as
      | {
          id: string;
          projectId: string;
          projectName: string;
          teamId: string;
          teamName: string;
          name: string;
          createdAt: string;
          updatedAt: string;
        }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);

    const role = getEffectiveProjectRole(db, row.projectId, user.id);
    if (!role) return c.json({ error: 'Sem acesso a este arquivo' }, 403);

    return c.json({ file: row, role, access: roleToFigcraftAccess(role) });
  });

  app.post('/files/:fileId/session', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const config = c.get('config');

    const row = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, p.name as projectName, f.team_id as teamId, t.name as teamName,
                f.name, f.figcraft_file_id as figcraftFileId, f.deleted_at as deletedAt
         FROM files f
         JOIN projects p ON p.id = f.project_id
         JOIN teams t ON t.id = f.team_id
         WHERE f.id = ?`
      )
      .get(fileId) as
      | {
          id: string;
          projectId: string;
          projectName: string;
          teamId: string;
          teamName: string;
          name: string;
          figcraftFileId: string;
          deletedAt: string | null;
        }
      | undefined;

    if (!row || row.deletedAt) return c.json({ error: 'Arquivo não encontrado ou na lixeira' }, 404);

    const role = getEffectiveProjectRole(db, row.projectId, user.id);
    if (!role) return c.json({ error: 'Sem acesso a este arquivo' }, 403);

    const access = roleToFigcraftAccess(role);
    const now = new Date();
    const expiresIso = new Date(now.getTime() + config.linkTtlHours * 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');

    await recycleSessionLinks(db, bridge, { fileId: row.id, userId: user.id, purpose: 'session' });

    const created = await bridge.createLink({
      figcraftFileId: row.figcraftFileId,
      access,
      label: `${user.email} (${role})`,
      expiresIso,
    });

    db.prepare(
      `INSERT INTO active_links (id, file_id, figcraft_file_id, figcraft_link_id, user_id, access, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'session', ?, ?)`
    ).run(generateId(), row.id, row.figcraftFileId, created.linkId, user.id, access, expiresIso, now.toISOString());

    // Only update file's modified metadata when opened with edit capability
    if (access === 'edit') {
      db.prepare('UPDATE files SET updated_at = ?, updated_by = ? WHERE id = ?').run(
        now.toISOString(),
        user.id,
        row.id
      );
    }

    const editorIframeUrl = `/figcraft/#join=${encodeURIComponent(created.joinUrl)}`;

    return c.json({
      file: {
        id: row.id,
        name: row.name,
        projectId: row.projectId,
        projectName: row.projectName,
        teamId: row.teamId,
        teamName: row.teamName,
      },
      role,
      access,
      expiresAt: expiresIso,
      joinUrl: created.joinUrl,
      editorIframeUrl,
    });
  });

  app.post('/files/:fileId/share', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const config = c.get('config');

    const row = db
      .prepare(
        `SELECT f.id, f.project_id as projectId, f.team_id as teamId, f.name, f.figcraft_file_id as figcraftFileId
         FROM files f
         WHERE f.id = ?`
      )
      .get(fileId) as
      | {
          id: string;
          projectId: string;
          teamId: string;
          name: string;
          figcraftFileId: string;
        }
      | undefined;

    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);

    const role = getEffectiveProjectRole(db, row.projectId, user.id);
    if (!role) return c.json({ error: 'Sem acesso a este arquivo' }, 403);

    const rawBody = (await c.req.text()).trim();
    let body: unknown = {};
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'JSON inválido' }, 400);
      }
    }
    const parsed = shareFileSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Parâmetros de compartilhamento inválidos' }, 400);
    }

    const maxAccess = roleToFigcraftAccess(role);
    if (ACCESS_RANK[parsed.data.access] > ACCESS_RANK[maxAccess]) {
      return c.json({ error: 'Permissão insuficiente para gerar link com este nível de acesso' }, 403);
    }

    const now = new Date();
    const expiresIso = new Date(now.getTime() + parsed.data.expiresInHours * 60 * 60 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');

    await recycleExpiredLinks(db, bridge, row.id);

    const created = await bridge.createLink({
      figcraftFileId: row.figcraftFileId,
      access: parsed.data.access,
      label: `share:${user.email} (${parsed.data.access})`,
      expiresIso,
    });

    db.prepare(
      `INSERT INTO active_links (id, file_id, figcraft_file_id, figcraft_link_id, user_id, access, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'share', ?, ?)`
    ).run(
      generateId(),
      row.id,
      row.figcraftFileId,
      created.linkId,
      user.id,
      parsed.data.access,
      expiresIso,
      now.toISOString()
    );

    const baseUrl = config.publicUrl.replace(/\/+$/, '');
    const hubUrl = `${baseUrl}/files/${row.id}`;
    const shareUrl = `${baseUrl}/figcraft/#join=${encodeURIComponent(created.joinUrl)}`;

    return c.json({
      hubUrl,
      shareUrl,
      joinUrl: created.joinUrl,
      access: parsed.data.access,
      expiresAt: expiresIso,
    });
  });

  app.patch('/files/:fileId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const row = db
      .prepare('SELECT id, team_id, project_id, name, archived_at, deleted_at FROM files WHERE id = ?')
      .get(fileId) as
      | { id: string; team_id: string; project_id: string; name: string; archived_at: string | null; deleted_at: string | null }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);
    if (row.deleted_at) return c.json({ error: 'Restaure o arquivo da lixeira antes de editá-lo' }, 400);

    if (!canEditFiles(getEffectiveProjectRole(db, row.project_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = updateFileSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const nextName = parsed.data.name ?? row.name;
    let nextProjectId = row.project_id;
    let nextProjectName: string | undefined;

    if (parsed.data.projectId && parsed.data.projectId !== row.project_id) {
      const targetProject = db
        .prepare('SELECT id, team_id, name FROM projects WHERE id = ?')
        .get(parsed.data.projectId) as { id: string; team_id: string; name: string } | undefined;
      if (!targetProject) return c.json({ error: 'Projeto de destino não encontrado' }, 404);
      if (targetProject.team_id !== row.team_id) {
        return c.json({ error: 'O projeto de destino deve pertencer ao mesmo time' }, 400);
      }
      if (!canEditFiles(getEffectiveProjectRole(db, targetProject.id, user.id))) {
        return c.json({ error: 'Permissão insuficiente no projeto de destino' }, 403);
      }
      nextProjectId = targetProject.id;
      nextProjectName = targetProject.name;
    } else {
      const currentProject = db
        .prepare('SELECT name FROM projects WHERE id = ?')
        .get(row.project_id) as { name: string } | undefined;
      nextProjectName = currentProject?.name;
    }

    const now = new Date().toISOString();
    const nextArchivedAt =
      parsed.data.archived === undefined ? row.archived_at : parsed.data.archived ? now : null;
    db.prepare(
      'UPDATE files SET name = ?, project_id = ?, archived_at = ?, updated_at = ?, updated_by = ? WHERE id = ?'
    ).run(nextName, nextProjectId, nextArchivedAt, now, user.id, fileId);
    if (nextProjectId !== row.project_id) {
      db.prepare('UPDATE projects SET updated_at = ? WHERE id IN (?, ?)').run(now, row.project_id, nextProjectId);
    }

    return c.json({
      ok: true,
      name: nextName,
      projectId: nextProjectId,
      projectName: nextProjectName,
      archivedAt: nextArchivedAt,
      updatedAt: now,
    });
  });

  app.post('/files/:fileId/restore', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const db = c.get('db');
    const row = db.prepare('SELECT id, team_id, project_id, deleted_at FROM files WHERE id = ?').get(fileId) as
      | { id: string; team_id: string; project_id: string; deleted_at: string | null }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);
    if (!canEditFiles(getEffectiveProjectRole(db, row.project_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE files SET deleted_at = NULL, updated_at = ?, updated_by = ? WHERE id = ?').run(
      now,
      user.id,
      fileId
    );
    return c.json({ ok: true });
  });

  app.delete('/teams/:teamId/files/trash', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    if (!canEditFiles(getTeamMemberRole(db, teamId, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const trashed = db
      .prepare('SELECT id, figcraft_file_id FROM files WHERE team_id = ? AND deleted_at IS NOT NULL')
      .all(teamId) as Array<{ id: string; figcraft_file_id: string }>;

    for (const item of trashed) {
      try {
        await bridge.removeFile(item.figcraft_file_id);
      } catch (err) {
        process.stderr.write(`[files] warning removing figcraft file ${item.figcraft_file_id}: ${String(err)}\n`);
      }
      const thumbPath = getThumbnailPath(c.get('config').dbPath, item.id);
      if (thumbPath) {
        try {
          fs.unlinkSync(thumbPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            process.stderr.write(`[files] warning removing thumbnail ${thumbPath}: ${String(err)}\n`);
          }
        }
      }
    }

    db.prepare('DELETE FROM files WHERE team_id = ? AND deleted_at IS NOT NULL').run(teamId);
    return c.json({ ok: true, deletedCount: trashed.length });
  });

  app.delete('/files/:fileId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const permanent = c.req.query('permanent') === 'true';
    const db = c.get('db');
    const bridge = c.get('bridge');
    const row = db.prepare('SELECT id, team_id, project_id, figcraft_file_id, deleted_at FROM files WHERE id = ?').get(fileId) as
      | { id: string; team_id: string; project_id: string; figcraft_file_id: string; deleted_at: string | null }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);

    if (!canEditFiles(getEffectiveProjectRole(db, row.project_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const now = new Date().toISOString();

    if (!permanent && !row.deleted_at) {
      const links = db
        .prepare('SELECT figcraft_link_id FROM active_links WHERE file_id = ? AND revoked_at IS NULL')
        .all(fileId) as Array<{ figcraft_link_id: string }>;
      for (const link of links) {
        try {
          await bridge.revokeLink(row.figcraft_file_id, link.figcraft_link_id);
        } catch {
          // Ignore already-expired links during soft delete
        }
      }
      db.prepare('UPDATE active_links SET revoked_at = ? WHERE file_id = ? AND revoked_at IS NULL').run(now, fileId);
      db.prepare('UPDATE files SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(
        now,
        now,
        user.id,
        fileId
      );
      return c.json({ ok: true, trashed: true });
    }

    try {
      await bridge.removeFile(row.figcraft_file_id);
    } catch (err) {
      process.stderr.write(`[files] warning removing figcraft file ${row.figcraft_file_id}: ${String(err)}\n`);
    }
    db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
    const thumbPath = getThumbnailPath(c.get('config').dbPath, fileId);
    if (thumbPath) {
      try {
        fs.unlinkSync(thumbPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          process.stderr.write(`[files] warning removing thumbnail ${thumbPath}: ${String(err)}\n`);
        }
      }
    }
    return c.json({ ok: true, trashed: false });
  });

  app.get('/files/:fileId/thumbnail', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const thumbPath = getThumbnailPath(c.get('config').dbPath, fileId);
    if (!thumbPath) return c.json({ error: 'ID inválido' }, 400);

    const db = c.get('db');
    const row = db.prepare('SELECT id, team_id, project_id FROM files WHERE id = ?').get(fileId) as
      | { id: string; team_id: string; project_id: string }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);

    if (!getEffectiveProjectRole(db, row.project_id, user.id)) {
      return c.json({ error: 'Sem acesso a este arquivo' }, 403);
    }

    if (!fs.existsSync(thumbPath)) {
      return c.json({ error: 'Thumbnail ainda não gerada' }, 404);
    }

    const buf = fs.readFileSync(thumbPath);
    const mime = detectImageMime(buf) || 'image/png';
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.post('/files/:fileId/thumbnail', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const fileId = c.req.param('fileId');
    const thumbPath = getThumbnailPath(c.get('config').dbPath, fileId);
    if (!thumbPath) return c.json({ error: 'ID inválido' }, 400);

    const db = c.get('db');
    const row = db.prepare('SELECT id, team_id, project_id FROM files WHERE id = ?').get(fileId) as
      | { id: string; team_id: string; project_id: string }
      | undefined;
    if (!row) return c.json({ error: 'Arquivo não encontrado' }, 404);

    if (!canEditFiles(getEffectiveProjectRole(db, row.project_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const raw = await c.req.arrayBuffer();
    if (raw.byteLength === 0 || raw.byteLength > MAX_THUMBNAIL_BYTES) {
      return c.json({ error: 'Thumbnail inválida ou maior que 2 MB' }, 400);
    }

    const buf = Buffer.from(raw);
    if (!detectImageMime(buf)) {
      return c.json({ error: 'Formato de imagem não suportado (use PNG, JPEG ou WebP)' }, 400);
    }

    fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
    fs.writeFileSync(thumbPath, buf);
    return c.json({ ok: true });
  });

  return app;
}
