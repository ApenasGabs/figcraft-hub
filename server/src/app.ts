import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { SESSION_COOKIE_NAME, getUserBySessionToken, type AuthUser } from './auth/service.js';
import type { HubConfig } from './config.js';
import type { FigcraftBridge } from './figcraft/bridge.js';
import { revokeLinksByIds } from './figcraft/link-cleanup.js';
import { recordMcpAuditLog } from './mcp/audit-log.js';
import { McpSessionManager } from './mcp/session-manager.js';
import { createAuthRoutes } from './routes/auth.js';
import { createFileRoutes } from './routes/files.js';
import { createMcpRoutes } from './routes/mcp.js';
import { createMcpLogsRoutes } from './routes/mcp-logs.js';
import { createOAuthApiRoutes, createOAuthPublicRoutes, createWellKnownRoutes } from './routes/oauth.js';
import { createProjectRoutes } from './routes/projects.js';
import { createTeamRoutes } from './routes/teams.js';
import { createTokenRoutes } from './routes/tokens.js';

export type AppEnv = {
  Variables: {
    db: Database.Database;
    config: HubConfig;
    bridge: FigcraftBridge;
    user: AuthUser | null;
  };
};

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isPublicRemoteMcpPath(pathname: string): boolean {
  return (
    pathname === '/mcp' ||
    pathname === '/mcp/' ||
    pathname.startsWith('/.well-known/') ||
    pathname.startsWith('/oauth/')
  );
}

export function createApp(deps: {
  db: Database.Database;
  config: HubConfig;
  bridge: FigcraftBridge;
  mcpSessionManager?: McpSessionManager;
}) {
  const app = new Hono<AppEnv>();
  const expectedOrigin = new URL(deps.config.publicUrl).origin;
  const sessionManager =
    deps.mcpSessionManager ||
    new McpSessionManager({
      cliBin: deps.config.figcraftCliBin,
      wsPublicUrl: deps.config.wsPublicUrl,
      sessionTtlMinutes: deps.config.mcpSessionTtlMinutes,
      maxSessions: deps.config.mcpMaxSessions,
    });
  sessionManager.setOnDestroy(async (session) => {
    await revokeLinksByIds(deps.db, deps.bridge, session.openedLinks);
  });
  sessionManager.setOnLifecycleEvent((ev) => {
    recordMcpAuditLog(deps.db, {
      eventType: 'lifecycle',
      userId: ev.userId,
      userEmail: ev.userEmail || null,
      clientId: ev.clientId || null,
      sessionId: ev.sessionId,
      rpcMethod: ev.event,
      isError: Boolean(ev.isError),
      errorMessage: ev.detail || null,
    });
  });

  app.use('*', async (c, next) => {
    const pathname = c.req.path;
    const publicMcp = isPublicRemoteMcpPath(pathname);

    if (publicMcp) {
      const reqOrigin = c.req.header('origin');
      c.header('Access-Control-Allow-Origin', reqOrigin || '*');
      c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
      c.header('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
      if (reqOrigin) {
        c.header('Vary', 'Origin');
      }
      if (c.req.method === 'OPTIONS') {
        return c.body(null, 204);
      }
    }

    // Protect cookie-authenticated mutations against cross-subdomain CSRF
    if (!publicMcp && MUTATING_METHODS.has(c.req.method)) {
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
  app.route('/api/tokens', createTokenRoutes());
  app.route('/api/oauth', createOAuthApiRoutes());
  app.route('/api/mcp', createMcpLogsRoutes());
  app.route('/api', createProjectRoutes());
  app.route('/api', createFileRoutes());

  app.route('/.well-known', createWellKnownRoutes());
  app.route('/oauth', createOAuthPublicRoutes());
  app.route('/mcp', createMcpRoutes(sessionManager));

  app.onError((err, c) => {
    process.stderr.write(`[figcraft-hub] error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    return c.json({ error: 'Erro interno do servidor' }, 500);
  });

  return app;
}
