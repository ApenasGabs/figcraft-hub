import { Hono } from 'hono';
import type { AppEnv } from '../app.js';
import { clearMcpAuditLogs, queryMcpAuditLogs } from '../mcp/audit-log.js';

export function createMcpLogsRoutes() {
  const router = new Hono<AppEnv>();

  router.get('/logs', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const onlyErrors = c.req.query('onlyErrors') === 'true' || c.req.query('onlyErrors') === '1';
    const tool = c.req.query('tool')?.trim() || null;
    const sessionId = c.req.query('sessionId')?.trim() || null;
    const rawLimit = Number.parseInt(c.req.query('limit') || '100', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 100;

    const data = queryMcpAuditLogs(c.get('db'), {
      userId: user.isSuperadmin ? null : user.id,
      onlyErrors,
      tool,
      sessionId,
      limit,
    });

    return c.json(data);
  });

  router.delete('/logs', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    if (!user.isSuperadmin) {
      return c.json({ error: 'Apenas administradores podem limpar os logs MCP' }, 403);
    }
    const deleted = clearMcpAuditLogs(c.get('db'));
    return c.json({ ok: true, deleted });
  });

  return router;
}
