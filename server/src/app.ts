import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { SESSION_COOKIE_NAME, getUserBySessionToken, type AuthUser } from './auth/service.js';
import type { HubConfig } from './config.js';
import type { FigcraftBridge } from './figcraft/bridge.js';
import { createAuthRoutes } from './routes/auth.js';
import { createFileRoutes } from './routes/files.js';
import { createProjectRoutes } from './routes/projects.js';
import { createTeamRoutes } from './routes/teams.js';

export type AppEnv = {
  Variables: {
    db: Database.Database;
    config: HubConfig;
    bridge: FigcraftBridge;
    user: AuthUser | null;
  };
};

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createApp(deps: { db: Database.Database; config: HubConfig; bridge: FigcraftBridge }) {
  const app = new Hono<AppEnv>();
  const expectedOrigin = new URL(deps.config.publicUrl).origin;

  app.use('*', async (c, next) => {
    // Protect cookie-authenticated mutations against cross-subdomain CSRF
    if (MUTATING_METHODS.has(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin && origin !== expectedOrigin) {
        const host = c.req.header('host');
        const sameHostHttp = host && (origin === `http://${host}` || origin === `https://${host}`);
        if (!sameHostHttp) {
          return c.json({ error: 'Origem da requisição não permitida' }, 403);
        }
      }
    }

    c.set('db', deps.db);
    c.set('config', deps.config);
    c.set('bridge', deps.bridge);
    const token = getCookie(c, SESSION_COOKIE_NAME);
    const user = token ? getUserBySessionToken(deps.db, token) : null;
    c.set('user', user);
    await next();
  });

  app.get('/api/health', (c) => c.json({ status: 'ok', service: 'figcraft-hub' }));

  app.route('/api/auth', createAuthRoutes());
  app.route('/api/teams', createTeamRoutes());
  app.route('/api', createProjectRoutes());
  app.route('/api', createFileRoutes());

  app.onError((err, c) => {
    process.stderr.write(`[figcraft-hub] error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    return c.json({ error: 'Erro interno do servidor' }, 500);
  });

  return app;
}
