import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import {
  canEditFiles,
  canManageTeam,
  generateId,
  generateToken,
  getProjectMemberRole,
  getTeamMemberRole,
} from '../auth/service.js';

const projectSchema = z.object({
  name: z.string().trim().min(1, 'Nome do projeto é obrigatório').max(100),
  description: z.string().trim().max(300).optional().default(''),
});

const projectRoleEnum = z.enum(['editor', 'commenter', 'viewer']);

const addProjectMemberSchema = z.object({
  email: z.string().trim().email('E-mail inválido'),
  role: projectRoleEnum.default('commenter'),
});

const updateProjectMemberRoleSchema = z.object({
  role: projectRoleEnum,
});

const createProjectInviteSchema = z.object({
  email: z.string().trim().email().optional().or(z.literal('')),
  role: projectRoleEnum.default('commenter'),
  expiresInDays: z.number().int().min(1).max(30).default(7),
});

async function revokeUserLinksInProject(
  c: { get: AppEnv['Variables'] extends Record<string, unknown> ? <K extends keyof AppEnv['Variables']>(k: K) => AppEnv['Variables'][K] : never },
  projectId: string,
  userId: string
): Promise<void> {
  const db = c.get('db');
  const bridge = c.get('bridge');
  const active = db
    .prepare(
      `SELECT al.id, al.figcraft_file_id, al.figcraft_link_id
       FROM active_links al
       JOIN files f ON f.id = al.file_id
       WHERE f.project_id = ? AND al.user_id = ? AND al.revoked_at IS NULL`
    )
    .all(projectId, userId) as Array<{ id: string; figcraft_file_id: string; figcraft_link_id: string }>;

  const now = new Date().toISOString();
  for (const link of active) {
    try {
      await bridge.revokeLink(link.figcraft_file_id, link.figcraft_link_id);
      db.prepare('UPDATE active_links SET revoked_at = ? WHERE id = ?').run(now, link.id);
    } catch (err) {
      const msg = String(err);
      process.stderr.write(`[projects] warning revoking link ${link.figcraft_link_id}: ${msg}\n`);
      if (msg.includes('not found') || msg.includes("isn't on the server")) {
        db.prepare('UPDATE active_links SET revoked_at = ? WHERE id = ?').run(now, link.id);
      }
    }
  }
}

export function createProjectRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/teams/:teamId/projects', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const teamRole = getTeamMemberRole(db, teamId, user.id);

    if (teamRole) {
      const projects = db
        .prepare(
          `SELECT p.id, p.team_id as teamId, p.name, p.description, p.created_at as createdAt, p.updated_at as updatedAt,
                  ? as role,
                  (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.archived_at IS NULL AND f.deleted_at IS NULL) as fileCount,
                  (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = p.id) as projectMemberCount
           FROM projects p
           WHERE p.team_id = ?
           ORDER BY p.updated_at DESC`
        )
        .all(teamRole, teamId);

      return c.json({ projects });
    }

    const projects = db
      .prepare(
        `SELECT p.id, p.team_id as teamId, p.name, p.description, p.created_at as createdAt, p.updated_at as updatedAt,
                pm.role as role,
                (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.archived_at IS NULL AND f.deleted_at IS NULL) as fileCount,
                (SELECT COUNT(*) FROM project_members pm2 WHERE pm2.project_id = p.id) as projectMemberCount
         FROM projects p
         JOIN project_members pm ON pm.project_id = p.id
         WHERE p.team_id = ? AND pm.user_id = ?
         ORDER BY p.updated_at DESC`
      )
      .all(teamId, user.id);

    if (projects.length === 0) {
      return c.json({ error: 'Sem acesso a este time' }, 403);
    }

    return c.json({ projects });
  });

  app.post('/teams/:teamId/projects', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const role = getTeamMemberRole(db, teamId, user.id);
    if (!canEditFiles(role)) {
      return c.json({ error: 'Permissão insuficiente para criar projetos' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = projectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const id = generateId();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO projects (id, team_id, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, teamId, parsed.data.name, parsed.data.description, user.id, now, now);

    return c.json(
      {
        project: {
          id,
          teamId,
          name: parsed.data.name,
          description: parsed.data.description,
          fileCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      },
      201
    );
  });

  app.patch('/projects/:projectId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canEditFiles(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = projectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(
      parsed.data.name,
      parsed.data.description,
      now,
      projectId
    );
    return c.json({ ok: true, name: parsed.data.name, description: parsed.data.description, updatedAt: now });
  });

  app.delete('/projects/:projectId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Apenas owners/admins podem excluir projetos' }, 403);
    }

    const files = db
      .prepare('SELECT figcraft_file_id FROM files WHERE project_id = ?')
      .all(projectId) as Array<{ figcraft_file_id: string }>;

    for (const f of files) {
      try {
        await bridge.removeFile(f.figcraft_file_id);
      } catch (err) {
        process.stderr.write(`[projects] warning removing figcraft file ${f.figcraft_file_id}: ${String(err)}\n`);
      }
    }

    db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    return c.json({ ok: true });
  });

  app.get('/projects/:projectId/members', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id, name FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string; name: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Apenas owners/admins podem gerenciar acessos do projeto' }, 403);
    }

    const members = db
      .prepare(
        `SELECT u.id, u.name, u.email, pm.role, pm.joined_at as joinedAt
         FROM project_members pm
         JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ?
         ORDER BY CASE pm.role WHEN 'editor' THEN 0 WHEN 'commenter' THEN 1 ELSE 2 END, u.name ASC`
      )
      .all(projectId);

    const invites = db
      .prepare(
        `SELECT id, token, email, role, expires_at as expiresAt, created_at as createdAt
         FROM team_invites
         WHERE project_id = ? AND accepted_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`
      )
      .all(projectId, new Date().toISOString());

    return c.json({
      project: { id: project.id, name: project.name, teamId: project.team_id },
      members,
      invites,
    });
  });

  app.post('/projects/:projectId/members', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Apenas owners/admins podem gerenciar acessos do projeto' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = addProjectMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const email = parsed.data.email.toLowerCase();
    const targetUser = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(email) as
      | { id: string; name: string; email: string }
      | undefined;
    if (!targetUser) {
      return c.json({ error: 'Usuário não encontrado. Gere um link de convite para este e-mail.' }, 404);
    }

    if (getTeamMemberRole(db, project.team_id, targetUser.id)) {
      return c.json({ error: 'Este usuário já é membro do time inteiro e já tem acesso ao projeto.' }, 409);
    }

    const existingRole = getProjectMemberRole(db, projectId, targetUser.id);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added_by, joined_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`
    ).run(projectId, targetUser.id, parsed.data.role, user.id, now);

    if (existingRole && existingRole !== parsed.data.role) {
      await revokeUserLinksInProject(c, projectId, targetUser.id);
    }

    return c.json(
      {
        member: {
          id: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          role: parsed.data.role,
          joinedAt: now,
        },
      },
      201
    );
  });

  app.patch('/projects/:projectId/members/:memberId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const memberId = c.req.param('memberId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    if (!getProjectMemberRole(db, projectId, memberId)) {
      return c.json({ error: 'Membro do projeto não encontrado' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = updateProjectMemberRoleSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Papel inválido' }, 400);

    db.prepare('UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?').run(
      parsed.data.role,
      projectId,
      memberId
    );
    await revokeUserLinksInProject(c, projectId, memberId);

    return c.json({ ok: true, role: parsed.data.role });
  });

  app.delete('/projects/:projectId/members/:memberId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const memberId = c.req.param('memberId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    const myTeamRole = getTeamMemberRole(db, project.team_id, user.id);
    if (memberId !== user.id && !canManageTeam(myTeamRole)) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    if (!getProjectMemberRole(db, projectId, memberId)) {
      return c.json({ error: 'Membro do projeto não encontrado' }, 404);
    }

    await revokeUserLinksInProject(c, projectId, memberId);
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(projectId, memberId);
    return c.json({ ok: true });
  });

  app.post('/projects/:projectId/invites', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const db = c.get('db');
    const config = c.get('config');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = createProjectInviteSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Dados de convite inválidos' }, 400);

    const id = generateId();
    const token = generateToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000).toISOString();
    const email = parsed.data.email ? parsed.data.email.toLowerCase() : null;

    db.prepare(
      'INSERT INTO team_invites (id, team_id, project_id, token, email, role, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, project.team_id, projectId, token, email, parsed.data.role, user.id, expiresAt, now.toISOString());

    return c.json(
      {
        invite: {
          id,
          projectId,
          token,
          email,
          role: parsed.data.role,
          expiresAt,
          inviteUrl: `${config.publicUrl}/?invite=${token}`,
        },
      },
      201
    );
  });

  app.delete('/projects/:projectId/invites/:inviteId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const projectId = c.req.param('projectId');
    const inviteId = c.req.param('inviteId');
    const db = c.get('db');
    const project = db.prepare('SELECT id, team_id FROM projects WHERE id = ?').get(projectId) as
      | { id: string; team_id: string }
      | undefined;
    if (!project) return c.json({ error: 'Projeto não encontrado' }, 404);

    if (!canManageTeam(getTeamMemberRole(db, project.team_id, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    db.prepare('DELETE FROM team_invites WHERE id = ? AND project_id = ?').run(inviteId, projectId);
    return c.json({ ok: true });
  });

  return app;
}
