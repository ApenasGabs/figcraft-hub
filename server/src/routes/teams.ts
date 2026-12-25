import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import {
  canManageTeam,
  generateId,
  generateToken,
  getHighestProjectRoleInTeam,
  getProjectMemberRole,
  getTeamMemberRole,
  slugify,
} from '../auth/service.js';

const createTeamSchema = z.object({
  name: z.string().trim().min(2, 'Nome do time precisa ter pelo menos 2 caracteres').max(80),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(['admin', 'editor', 'commenter', 'viewer']),
});

const createInviteSchema = z.object({
  email: z.string().trim().email().optional().or(z.literal('')),
  role: z.enum(['admin', 'editor', 'commenter', 'viewer']).default('editor'),
  expiresInDays: z.number().int().min(1).max(30).default(7),
});

async function revokeUserLinksInTeam(
  c: { get: AppEnv['Variables'] extends Record<string, unknown> ? <K extends keyof AppEnv['Variables']>(k: K) => AppEnv['Variables'][K] : never },
  teamId: string,
  userId: string
): Promise<void> {
  const db = c.get('db');
  const bridge = c.get('bridge');
  const active = db
    .prepare(
      `SELECT al.id, al.figcraft_file_id, al.figcraft_link_id
       FROM active_links al
       JOIN files f ON f.id = al.file_id
       WHERE f.team_id = ? AND al.user_id = ? AND al.revoked_at IS NULL`
    )
    .all(teamId, userId) as Array<{ id: string; figcraft_file_id: string; figcraft_link_id: string }>;

  const now = new Date().toISOString();
  for (const link of active) {
    try {
      await bridge.revokeLink(link.figcraft_file_id, link.figcraft_link_id);
      db.prepare('UPDATE active_links SET revoked_at = ? WHERE id = ?').run(now, link.id);
    } catch (err) {
      const msg = String(err);
      process.stderr.write(`[teams] warning revoking link ${link.figcraft_link_id}: ${msg}\n`);
      if (msg.includes('not found') || msg.includes("isn't on the server")) {
        db.prepare('UPDATE active_links SET revoked_at = ? WHERE id = ?').run(now, link.id);
      }
    }
  }
}

export function createTeamRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const db = c.get('db');
    const teamRows = db
      .prepare(
        `SELECT t.id, t.name, t.slug, t.created_at as createdAt, tm.role,
                'team' as accessScope,
                (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) as memberCount,
                (SELECT COUNT(*) FROM projects p WHERE p.team_id = t.id) as projectCount,
                (SELECT COUNT(*) FROM files f WHERE f.team_id = t.id AND f.archived_at IS NULL AND f.deleted_at IS NULL) as fileCount
         FROM teams t
         JOIN team_members tm ON tm.team_id = t.id
         WHERE tm.user_id = ?
         ORDER BY t.created_at ASC`
      )
      .all(user.id) as Array<{
      id: string;
      name: string;
      slug: string;
      createdAt: string;
      role: string;
      accessScope: 'team' | 'project';
      memberCount: number;
      projectCount: number;
      fileCount: number;
    }>;

    const projectOnlyTeams = db
      .prepare(
        `SELECT DISTINCT t.id, t.name, t.slug, t.created_at as createdAt,
                (SELECT COUNT(*) FROM project_members pm2 JOIN projects p2 ON p2.id = pm2.project_id WHERE p2.team_id = t.id AND pm2.user_id = ?) as projectCount,
                (SELECT COUNT(*) FROM files f JOIN project_members pm3 ON pm3.project_id = f.project_id WHERE f.team_id = t.id AND pm3.user_id = ? AND f.archived_at IS NULL AND f.deleted_at IS NULL) as fileCount
         FROM teams t
         JOIN projects p ON p.team_id = t.id
         JOIN project_members pm ON pm.project_id = p.id
         WHERE pm.user_id = ?
           AND NOT EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = ?)
         ORDER BY t.created_at ASC`
      )
      .all(user.id, user.id, user.id, user.id) as Array<{
      id: string;
      name: string;
      slug: string;
      createdAt: string;
      projectCount: number;
      fileCount: number;
    }>;

    const extraTeams = projectOnlyTeams.map((t) => ({
      ...t,
      role: getHighestProjectRoleInTeam(db, t.id, user.id) ?? 'viewer',
      accessScope: 'project' as const,
      memberCount: 0,
    }));

    return c.json({ teams: [...teamRows, ...extraTeams] });
  });

  app.post('/', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const body = await c.req.json().catch(() => null);
    const parsed = createTeamSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const db = c.get('db');
    const teamId = generateId();
    const projectId = generateId();
    const slug = slugify(parsed.data.name);
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      db.prepare('INSERT INTO teams (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(
        teamId,
        parsed.data.name,
        slug,
        user.id,
        now
      );
      db.prepare('INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(
        teamId,
        user.id,
        'owner',
        now
      );
      db.prepare(
        'INSERT INTO projects (id, team_id, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(projectId, teamId, 'Geral', 'Projeto inicial do time', user.id, now, now);
    });
    tx();

    return c.json(
      {
        team: {
          id: teamId,
          name: parsed.data.name,
          slug,
          role: 'owner',
          memberCount: 1,
          projectCount: 1,
          fileCount: 0,
          createdAt: now,
        },
      },
      201
    );
  });

  app.patch('/:teamId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const role = getTeamMemberRole(db, teamId, user.id);
    if (!canManageTeam(role)) return c.json({ error: 'Permissão insuficiente' }, 403);

    const body = await c.req.json().catch(() => null);
    const parsed = createTeamSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    db.prepare('UPDATE teams SET name = ? WHERE id = ?').run(parsed.data.name, teamId);
    return c.json({ ok: true, name: parsed.data.name });
  });

  app.delete('/:teamId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const bridge = c.get('bridge');
    const role = getTeamMemberRole(db, teamId, user.id);
    if (role !== 'owner') return c.json({ error: 'Apenas o owner pode excluir o time' }, 403);

    const files = db
      .prepare('SELECT figcraft_file_id FROM files WHERE team_id = ?')
      .all(teamId) as Array<{ figcraft_file_id: string }>;

    for (const f of files) {
      try {
        await bridge.removeFile(f.figcraft_file_id);
      } catch (err) {
        process.stderr.write(`[teams] warning removing figcraft file ${f.figcraft_file_id}: ${String(err)}\n`);
      }
    }

    db.prepare('DELETE FROM teams WHERE id = ?').run(teamId);
    return c.json({ ok: true });
  });

  app.get('/:teamId/members', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const role = getTeamMemberRole(db, teamId, user.id);
    if (!role) return c.json({ error: 'Sem acesso a este time' }, 403);

    const members = db
      .prepare(
        `SELECT u.id, u.name, u.email, tm.role, tm.joined_at as joinedAt
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = ?
         ORDER BY CASE tm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 WHEN 'commenter' THEN 3 ELSE 4 END, u.name ASC`
      )
      .all(teamId);

    const invites = canManageTeam(role)
      ? db
          .prepare(
            `SELECT id, token, email, role, expires_at as expiresAt, created_at as createdAt
             FROM team_invites
             WHERE team_id = ? AND project_id IS NULL AND accepted_at IS NULL AND expires_at > ?
             ORDER BY created_at DESC`
          )
          .all(teamId, new Date().toISOString())
      : [];

    return c.json({ members, invites, currentUserRole: role });
  });

  app.patch('/:teamId/members/:memberId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const memberId = c.req.param('memberId');
    const db = c.get('db');
    const myRole = getTeamMemberRole(db, teamId, user.id);
    if (!canManageTeam(myRole)) return c.json({ error: 'Permissão insuficiente' }, 403);

    const targetRole = getTeamMemberRole(db, teamId, memberId);
    if (!targetRole) return c.json({ error: 'Membro não encontrado' }, 404);
    if (targetRole === 'owner') return c.json({ error: 'Não é possível alterar o papel do owner' }, 400);

    const body = await c.req.json().catch(() => null);
    const parsed = updateMemberRoleSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Papel inválido' }, 400);

    db.prepare('UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ?').run(
      parsed.data.role,
      teamId,
      memberId
    );
    await revokeUserLinksInTeam(c, teamId, memberId);

    return c.json({ ok: true, role: parsed.data.role });
  });

  app.delete('/:teamId/members/:memberId', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const memberId = c.req.param('memberId');
    const db = c.get('db');
    const myRole = getTeamMemberRole(db, teamId, user.id);
    const targetRole = getTeamMemberRole(db, teamId, memberId);

    if (!targetRole) return c.json({ error: 'Membro não encontrado' }, 404);
    if (targetRole === 'owner') return c.json({ error: 'O owner não pode ser removido' }, 400);
    if (memberId !== user.id && !canManageTeam(myRole)) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    await revokeUserLinksInTeam(c, teamId, memberId);
    db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(teamId, memberId);
    db.prepare(
      'DELETE FROM project_members WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE team_id = ?)'
    ).run(memberId, teamId);
    return c.json({ ok: true });
  });

  app.post('/:teamId/invites', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const db = c.get('db');
    const config = c.get('config');
    const myRole = getTeamMemberRole(db, teamId, user.id);
    if (!canManageTeam(myRole)) return c.json({ error: 'Permissão insuficiente' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const parsed = createInviteSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Dados de convite inválidos' }, 400);

    const id = generateId();
    const token = generateToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000).toISOString();
    const email = parsed.data.email ? parsed.data.email.toLowerCase() : null;

    db.prepare(
      'INSERT INTO team_invites (id, team_id, token, email, role, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, teamId, token, email, parsed.data.role, user.id, expiresAt, now.toISOString());

    return c.json(
      {
        invite: {
          id,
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

  app.delete('/:teamId/invites/:inviteId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const teamId = c.req.param('teamId');
    const inviteId = c.req.param('inviteId');
    const db = c.get('db');
    if (!canManageTeam(getTeamMemberRole(db, teamId, user.id))) {
      return c.json({ error: 'Permissão insuficiente' }, 403);
    }

    db.prepare('DELETE FROM team_invites WHERE id = ? AND team_id = ?').run(inviteId, teamId);
    return c.json({ ok: true });
  });

  app.post('/invites/:token/accept', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const token = c.req.param('token');
    const db = c.get('db');
    const invite = db
      .prepare('SELECT id, team_id, project_id, email, role, created_by, expires_at, accepted_at FROM team_invites WHERE token = ?')
      .get(token) as
      | {
          id: string;
          team_id: string;
          project_id: string | null;
          email: string | null;
          role: string;
          created_by: string;
          expires_at: string;
          accepted_at: string | null;
        }
      | undefined;

    if (!invite || invite.accepted_at || new Date(invite.expires_at).getTime() <= Date.now()) {
      return c.json({ error: 'Convite inválido ou expirado' }, 400);
    }
    if (invite.email && invite.email.toLowerCase() !== user.email.toLowerCase()) {
      return c.json({ error: 'Este convite foi emitido para outro e-mail' }, 403);
    }

    if (invite.project_id) {
      if (getTeamMemberRole(db, invite.team_id, user.id) || getProjectMemberRole(db, invite.project_id, user.id)) {
        return c.json({ ok: true, teamId: invite.team_id, projectId: invite.project_id, alreadyMember: true });
      }
    } else if (getTeamMemberRole(db, invite.team_id, user.id)) {
      return c.json({ ok: true, teamId: invite.team_id, alreadyMember: true });
    }

    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      const updated = db
        .prepare('UPDATE team_invites SET accepted_by = ?, accepted_at = ? WHERE id = ? AND accepted_at IS NULL')
        .run(user.id, now, invite.id);
      if (updated.changes !== 1) {
        return false;
      }
      if (invite.project_id) {
        const projectRole =
          invite.role === 'editor' || invite.role === 'commenter' || invite.role === 'viewer'
            ? invite.role
            : 'viewer';
        db.prepare(
          'INSERT OR IGNORE INTO project_members (project_id, user_id, role, added_by, joined_at) VALUES (?, ?, ?, ?, ?)'
        ).run(invite.project_id, user.id, projectRole, invite.created_by, now);
      } else {
        db.prepare(
          'INSERT OR IGNORE INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
        ).run(invite.team_id, user.id, invite.role, now);
        db.prepare(
          'DELETE FROM project_members WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE team_id = ?)'
        ).run(user.id, invite.team_id);
      }
      return true;
    });

    if (!tx()) {
      return c.json({ error: 'Convite já utilizado' }, 400);
    }

    return c.json({ ok: true, teamId: invite.team_id, ...(invite.project_id ? { projectId: invite.project_id } : {}) });
  });

  return app;
}
