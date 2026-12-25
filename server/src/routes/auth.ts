import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import {
  SESSION_COOKIE_NAME,
  createSession,
  deleteSession,
  generateId,
  hashPassword,
  hashToken,
  slugify,
  verifyPassword,
} from '../auth/service.js';

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Nome precisa ter pelo menos 2 caracteres').max(80),
  email: z.string().trim().email('E-mail inválido').max(160),
  password: z.string().min(8, 'Senha precisa ter pelo menos 8 caracteres').max(128),
  inviteToken: z.string().trim().optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

class RegisterValidationError extends Error {
  constructor(
    public readonly status: 400 | 403 | 409,
    message: string
  ) {
    super(message);
  }
}

export function createAuthRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/status', (c) => {
    const db = c.get('db');
    const config = c.get('config');
    const countRow = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };
    return c.json({
      hasUsers: countRow.count > 0,
      inviteOnly: config.inviteOnly,
    });
  });

  app.post('/register', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Dados inválidos' }, 400);
    }

    const db = c.get('db');
    const config = c.get('config');
    const { name, password, inviteToken } = parsed.data;
    const email = parsed.data.email.toLowerCase();

    // Hash password outside the DB transaction to avoid holding write lock during bcrypt
    const passwordHash = await hashPassword(password);
    const userId = generateId();
    const now = new Date().toISOString();

    let isFirstUser = false;

    const tx = db.transaction(() => {
      const userCount = (db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number }).count;
      isFirstUser = userCount === 0;

      let validInvite:
        | {
            id: string;
            team_id: string;
            project_id: string | null;
            role: string;
            email: string | null;
            created_by: string;
            expires_at: string;
            accepted_at: string | null;
          }
        | undefined;

      if (inviteToken) {
        validInvite = db
          .prepare('SELECT id, team_id, project_id, role, email, created_by, expires_at, accepted_at FROM team_invites WHERE token = ?')
          .get(inviteToken) as typeof validInvite;
        if (!validInvite || validInvite.accepted_at || new Date(validInvite.expires_at).getTime() <= Date.now()) {
          throw new RegisterValidationError(400, 'Convite inválido ou expirado');
        }
        if (validInvite.email && validInvite.email.toLowerCase() !== email) {
          throw new RegisterValidationError(403, 'Este convite está vinculado a outro e-mail');
        }
      } else if (config.inviteOnly && !isFirstUser) {
        throw new RegisterValidationError(
          403,
          'Cadastro aberto desabilitado. Solicite um link de convite a um administrador.'
        );
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        throw new RegisterValidationError(409, 'Já existe uma conta com este e-mail');
      }

      db.prepare(
        'INSERT INTO users (id, name, email, password_hash, is_superadmin, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(userId, name, email, passwordHash, isFirstUser ? 1 : 0, now);

      if (validInvite) {
        const updated = db
          .prepare('UPDATE team_invites SET accepted_by = ?, accepted_at = ? WHERE id = ? AND accepted_at IS NULL')
          .run(userId, now, validInvite.id);
        if (updated.changes !== 1) {
          throw new RegisterValidationError(400, 'Convite já utilizado');
        }
        if (validInvite.project_id) {
          const projectRole =
            validInvite.role === 'editor' || validInvite.role === 'commenter' || validInvite.role === 'viewer'
              ? validInvite.role
              : 'viewer';
          db.prepare(
            'INSERT OR IGNORE INTO project_members (project_id, user_id, role, added_by, joined_at) VALUES (?, ?, ?, ?, ?)'
          ).run(validInvite.project_id, userId, projectRole, validInvite.created_by, now);
        } else {
          db.prepare(
            'INSERT OR IGNORE INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
          ).run(validInvite.team_id, userId, validInvite.role, now);
        }
      } else {
        const teamId = generateId();
        const projectId = generateId();
        db.prepare('INSERT INTO teams (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(
          teamId,
          `${name.split(' ')[0]}'s Team`,
          slugify(name),
          userId,
          now
        );
        db.prepare('INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(
          teamId,
          userId,
          'owner',
          now
        );
        db.prepare(
          'INSERT INTO projects (id, team_id, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(projectId, teamId, 'Primeiros Passos', 'Projeto inicial do seu workspace', userId, now, now);
      }
    });

    try {
      tx();
    } catch (err) {
      if (err instanceof RegisterValidationError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }

    const session = createSession(db, userId, config.sessionTtlDays);
    setCookie(c, SESSION_COOKIE_NAME, session.token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.publicUrl.startsWith('https://'),
      path: '/',
      maxAge: config.sessionTtlDays * 24 * 60 * 60,
    });

    return c.json(
      {
        user: {
          id: userId,
          name,
          email,
          isSuperadmin: isFirstUser,
          createdAt: now,
        },
      },
      201
    );
  });

  app.post('/login', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'E-mail ou senha inválidos' }, 400);
    }

    const db = c.get('db');
    const config = c.get('config');
    const email = parsed.data.email.toLowerCase();

    const row = db
      .prepare('SELECT id, name, email, password_hash, is_superadmin, created_at FROM users WHERE email = ?')
      .get(email) as
      | {
          id: string;
          name: string;
          email: string;
          password_hash: string;
          is_superadmin: number;
          created_at: string;
        }
      | undefined;

    if (!row || !(await verifyPassword(parsed.data.password, row.password_hash))) {
      return c.json({ error: 'E-mail ou senha incorretos' }, 401);
    }

    const session = createSession(db, row.id, config.sessionTtlDays);
    setCookie(c, SESSION_COOKIE_NAME, session.token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.publicUrl.startsWith('https://'),
      path: '/',
      maxAge: config.sessionTtlDays * 24 * 60 * 60,
    });

    return c.json({
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        isSuperadmin: row.is_superadmin === 1,
        createdAt: row.created_at,
      },
    });
  });

  app.post('/logout', (c) => {
    const db = c.get('db');
    const config = c.get('config');
    const token = getCookie(c, SESSION_COOKIE_NAME);
    if (token) {
      deleteSession(db, token);
    }
    deleteCookie(c, SESSION_COOKIE_NAME, {
      path: '/',
      sameSite: 'Lax',
      secure: config.publicUrl.startsWith('https://'),
    });
    return c.json({ ok: true });
  });

  app.get('/me', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    return c.json({ user });
  });

  app.post('/password', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const body = await c.req.json().catch(() => null);
    const parsed = changePasswordSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'A nova senha precisa ter pelo menos 8 caracteres' }, 400);
    }

    const db = c.get('db');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as
      | { password_hash: string }
      | undefined;
    if (!row || !(await verifyPassword(parsed.data.currentPassword, row.password_hash))) {
      return c.json({ error: 'Senha atual incorreta' }, 401);
    }

    const nextHash = await hashPassword(parsed.data.newPassword);
    const currentToken = getCookie(c, SESSION_COOKIE_NAME);
    const currentHash = currentToken ? hashToken(currentToken) : null;

    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(nextHash, user.id);
    if (currentHash) {
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(user.id, currentHash);
    }
    return c.json({ ok: true });
  });

  return app;
}
