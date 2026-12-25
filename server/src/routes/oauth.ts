import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { MCP_SCOPES, normalizeScopes } from '../auth/tokens.js';
import {
  createAuthorizationCode,
  deleteOAuthClient,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  getOAuthClient,
  listOAuthClients,
  listUserOAuthGrants,
  OAuthError,
  registerOAuthClient,
  revokeOAuthToken,
  revokeUserOAuthClient,
  validateRedirectUriMatch,
} from '../oauth/service.js';

const dcrSchema = z.object({
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().min(1)).min(1),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  scope: z.string().optional(),
});

const decisionSchema = z.object({
  client_id: z.string().min(1),
  redirect_uri: z.string().min(1),
  state: z.string().optional(),
  code_challenge: z.string().min(32),
  code_challenge_method: z.literal('S256'),
  resource: z.string().optional(),
  approve: z.boolean(),
  scopes: z.array(z.enum(['designs:read', 'designs:write'])).optional(),
});

async function parseTokenBody(req: Request): Promise<Record<string, string>> {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const json = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  const text = await req.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

function parseBasicClientAuth(header: string | undefined): { clientId?: string; clientSecret?: string } {
  if (!header || !header.startsWith('Basic ')) return {};
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx === -1) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return {};
  }
}

export function createWellKnownRoutes() {
  const router = new Hono<AppEnv>();

  const protectedResourceHandler = (c: { get: (k: 'config') => AppEnv['Variables']['config']; json: (data: unknown) => Response }) => {
    const config = c.get('config');
    return c.json({
      resource: `${config.publicUrl}/mcp`,
      authorization_servers: [config.publicUrl],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: 'FigCraft Hub MCP',
    });
  };

  router.get('/oauth-protected-resource', (c) => protectedResourceHandler(c));
  router.get('/oauth-protected-resource/mcp', (c) => protectedResourceHandler(c));

  router.get('/oauth-authorization-server', (c) => {
    const config = c.get('config');
    return c.json({
      issuer: config.publicUrl,
      authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
      token_endpoint: `${config.publicUrl}/oauth/token`,
      registration_endpoint: `${config.publicUrl}/oauth/register`,
      revocation_endpoint: `${config.publicUrl}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [...MCP_SCOPES],
      service_documentation: config.publicUrl,
    });
  });

  return router;
}

export function createOAuthPublicRoutes() {
  const router = new Hono<AppEnv>();

  // RFC 7591 Dynamic Client Registration
  router.post('/register', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = dcrSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Metadados de registro do cliente OAuth inválidos' },
        400
      );
    }

    try {
      const { client, clientSecret } = registerOAuthClient(c.get('db'), {
        clientName: parsed.data.client_name || 'Agente MCP',
        redirectUris: parsed.data.redirect_uris,
        grantTypes: parsed.data.grant_types,
        tokenEndpointAuthMethod: parsed.data.token_endpoint_auth_method,
        scope: parsed.data.scope,
      });

      return c.json(
        {
          client_id: client.clientId,
          ...(clientSecret ? { client_secret: clientSecret } : {}),
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          grant_types: client.grantTypes,
          response_types: ['code'],
          token_endpoint_auth_method: client.tokenEndpointAuthMethod,
          scope: client.scope,
          client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
        },
        201
      );
    } catch (err) {
      if (err instanceof OAuthError) {
        return c.json({ error: err.errorCode, error_description: err.errorDescription }, err.status);
      }
      throw err;
    }
  });

  // Authorization endpoint — validates parameters and redirects to React consent UI
  router.get('/authorize', (c) => {
    const db = c.get('db');
    const clientId = c.req.query('client_id') || '';
    const redirectUri = c.req.query('redirect_uri') || '';
    const responseType = c.req.query('response_type') || '';
    const codeChallenge = c.req.query('code_challenge') || '';
    const codeChallengeMethod = c.req.query('code_challenge_method') || '';
    const scope = c.req.query('scope') || 'designs:read';
    const state = c.req.query('state') || '';
    const resource = c.req.query('resource') || '';

    const client = getOAuthClient(db, clientId);
    if (!client || !validateRedirectUriMatch(client, redirectUri)) {
      return c.json({ error: 'invalid_request', error_description: 'client_id ou redirect_uri inválido' }, 400);
    }

    const redirectError = (error: string, desc: string) => {
      const url = new URL(redirectUri);
      url.searchParams.set('error', error);
      url.searchParams.set('error_description', desc);
      if (state) url.searchParams.set('state', state);
      return c.redirect(url.toString(), 302);
    };

    if (responseType !== 'code') {
      return redirectError('unsupported_response_type', 'Apenas response_type=code é suportado');
    }
    if (codeChallengeMethod !== 'S256' || codeChallenge.length < 32) {
      return redirectError('invalid_request', 'PKCE S256 (code_challenge + code_challenge_method=S256) é obrigatório');
    }

    const consentParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: normalizeScopes(scope).join(' '),
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    if (state) consentParams.set('state', state);
    if (resource) consentParams.set('resource', resource);

    return c.redirect(`/oauth/consent?${consentParams.toString()}`, 302);
  });

  // Token endpoint (authorization_code + refresh_token)
  router.post('/token', async (c) => {
    const body = await parseTokenBody(c.req.raw);
    const basic = parseBasicClientAuth(c.req.header('authorization'));
    const grantType = body.grant_type || '';
    const clientId = basic.clientId || body.client_id || '';
    const clientSecret = basic.clientSecret || body.client_secret || null;

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    try {
      if (grantType === 'authorization_code') {
        const result = exchangeAuthorizationCode(c.get('db'), {
          clientId,
          clientSecret,
          code: body.code || '',
          redirectUri: body.redirect_uri || '',
          codeVerifier: body.code_verifier || '',
        });
        return c.json(result, 200);
      }

      if (grantType === 'refresh_token') {
        const result = exchangeRefreshToken(c.get('db'), {
          clientId,
          clientSecret,
          refreshToken: body.refresh_token || '',
          requestedScope: body.scope || null,
        });
        return c.json(result, 200);
      }

      throw new OAuthError('unsupported_grant_type', `grant_type não suportado: ${grantType || '(vazio)'}`);
    } catch (err) {
      if (err instanceof OAuthError) {
        return c.json({ error: err.errorCode, error_description: err.errorDescription }, err.status);
      }
      throw err;
    }
  });

  // RFC 7009 Token Revocation
  router.post('/revoke', async (c) => {
    const body = await parseTokenBody(c.req.raw);
    if (body.token) {
      revokeOAuthToken(c.get('db'), body.token);
    }
    return c.json({ ok: true }, 200);
  });

  return router;
}

const createClientUiSchema = z.object({
  clientName: z.string().trim().min(2).max(120),
  redirectUris: z.array(z.string().trim().min(1)).min(1),
  scopes: z.array(z.enum(['designs:read', 'designs:write'])).min(1).default(['designs:read', 'designs:write']),
});

export function createOAuthApiRoutes() {
  const router = new Hono<AppEnv>();

  router.get('/authorize/info', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const clientId = c.req.query('client_id') || '';
    const redirectUri = c.req.query('redirect_uri') || '';
    const scope = c.req.query('scope') || 'designs:read';

    const client = getOAuthClient(c.get('db'), clientId);
    if (!client || !validateRedirectUriMatch(client, redirectUri)) {
      return c.json({ error: 'Solicitação OAuth inválida ou cliente desconhecido' }, 400);
    }

    return c.json({
      client: {
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri,
      },
      requestedScopes: normalizeScopes(scope),
    });
  });

  router.post('/authorize/decision', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const body = await c.req.json().catch(() => null);
    const parsed = decisionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Parâmetros de autorização inválidos', details: parsed.error.flatten() }, 400);
    }

    const db = c.get('db');
    const client = getOAuthClient(db, parsed.data.client_id);
    if (!client || !validateRedirectUriMatch(client, parsed.data.redirect_uri)) {
      return c.json({ error: 'Cliente OAuth ou redirect_uri inválido' }, 400);
    }

    const redirectUrl = new URL(parsed.data.redirect_uri);
    if (parsed.data.state) {
      redirectUrl.searchParams.set('state', parsed.data.state);
    }

    if (!parsed.data.approve) {
      redirectUrl.searchParams.set('error', 'access_denied');
      redirectUrl.searchParams.set('error_description', 'O usuário negou o acesso');
      return c.json({ redirectTo: redirectUrl.toString() });
    }

    const allowedClientScopes = normalizeScopes(client.scope);
    const requestedGrant = normalizeScopes(parsed.data.scopes?.length ? parsed.data.scopes : ['designs:read']);
    const grantedScopes = normalizeScopes(requestedGrant.filter((s) => allowedClientScopes.includes(s)));
    const code = createAuthorizationCode(db, {
      clientId: client.clientId,
      userId: user.id,
      redirectUri: parsed.data.redirect_uri,
      scopes: grantedScopes,
      codeChallenge: parsed.data.code_challenge,
      codeChallengeMethod: parsed.data.code_challenge_method,
      resource: parsed.data.resource || null,
    });

    redirectUrl.searchParams.set('code', code);
    return c.json({ redirectTo: redirectUrl.toString(), grantedScopes });
  });

  router.get('/clients', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    return c.json({ clients: listOAuthClients(c.get('db')) });
  });

  router.post('/clients', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);

    const body = await c.req.json().catch(() => null);
    const parsed = createClientUiSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Dados inválidos para registro do cliente OAuth', details: parsed.error.flatten() }, 400);
    }

    try {
      const { client } = registerOAuthClient(c.get('db'), {
        clientName: parsed.data.clientName,
        redirectUris: parsed.data.redirectUris,
        grantTypes: ['authorization_code', 'refresh_token'],
        tokenEndpointAuthMethod: 'none',
        scope: normalizeScopes(parsed.data.scopes).join(' '),
      });
      return c.json({ client }, 201);
    } catch (err) {
      if (err instanceof OAuthError) {
        return c.json({ error: err.errorDescription }, err.status);
      }
      throw err;
    }
  });

  router.delete('/clients/:clientId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    if (!user.isSuperadmin) {
      return c.json({ error: 'Apenas administradores podem remover clientes OAuth registrados' }, 403);
    }
    const clientId = c.req.param('clientId');
    const deleted = deleteOAuthClient(c.get('db'), clientId);
    if (!deleted) {
      return c.json({ error: 'Cliente OAuth não encontrado' }, 404);
    }
    return c.json({ ok: true });
  });

  router.get('/grants', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    return c.json({ grants: listUserOAuthGrants(c.get('db'), user.id) });
  });

  router.delete('/grants/:clientId', (c) => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'Não autenticado' }, 401);
    const clientId = c.req.param('clientId');
    const revoked = revokeUserOAuthClient(c.get('db'), user.id, clientId);
    if (!revoked) {
      return c.json({ error: 'Autorização não encontrada' }, 404);
    }
    return c.json({ ok: true });
  });

  return router;
}
