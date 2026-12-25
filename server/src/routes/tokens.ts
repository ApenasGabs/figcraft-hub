import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { createApiToken, listApiTokens, normalizeScopes, revokeApiToken } from '../auth/tokens.js';

const createTokenSchema = z.object({
  name: z.string().trim().min(2).max(80),
  scopes: z.array(z.enum(['designs:read', 'designs:write'])).min(1).default(['designs:read']),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

export function createTokenRoutes() {
  const router = new Hono<AppEnv>();

  router.get('/', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const tokens = listApiTokens(c.get('db'), user.id);
    const config = c.get('config');
    return c.json({
      tokens,
      mcpEndpoint: `${config.publicUrl}/mcp`,
    });
  });

  router.post('/', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const body = await c.req.json().catch(() => null);
    const parsed = createTokenSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Dados inválidos para criação do token', details: parsed.error.flatten() }, 400);
    }

    const created = createApiToken(c.get('db'), {
      userId: user.id,
      name: parsed.data.name,
      scopes: normalizeScopes(parsed.data.scopes),
      expiresInDays: parsed.data.expiresInDays === undefined ? 90 : parsed.data.expiresInDays,
    });

    return c.json(
      {
        token: created.token,
        record: created.record,
      },
      201
    );
  });

  router.delete('/:tokenId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const tokenId = c.req.param('tokenId');
    const revoked = revokeApiToken(c.get('db'), user.id, tokenId);
    if (!revoked) {
      return c.json({ error: 'Token não encontrado ou já revogado' }, 404);
    }
    return c.json({ ok: true });
  });

  return router;
}
