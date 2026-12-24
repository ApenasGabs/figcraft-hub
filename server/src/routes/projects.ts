import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { canEditFiles, canManageTeam, generateId, getTeamMemberRole } from '../auth/service.js';

const projectSchema = z.object({
  name: z.string().trim().min(1, 'Nome do projeto é obrigatório').max(100),
  description: z.string().trim().max(300).optional().default(''),
});

export function createProjectRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/teams/:teamId/projects', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    if (!getTeamMemberRole(db, teamId, user.id)) {
      return c.json({ error: 'Sem acesso a este time' }, 403);
    }

    const projects = db
      .prepare(
        `SELECT p.id, p.team_id as teamId, p.name, p.description, p.created_at as createdAt, p.updated_at as updatedAt,
                (SELECT COUNT(*) FROM files f WHERE f.project_id = p.id AND f.archived_at IS NULL AND f.deleted_at IS NULL) as fileCount
         FROM projects p
         WHERE p.team_id = ?
         ORDER BY p.updated_at DESC`
      )
      .all(teamId);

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

  return app;
}
