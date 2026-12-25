import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { generateId, generateToken, hashToken } from '../auth/service.js';
import {
  normalizeScopes,
  OAUTH_ACCESS_PREFIX,
  OAUTH_REFRESH_PREFIX,
  type McpScope,
} from '../auth/tokens.js';

export const OAUTH_CODE_TTL_SECONDS = 300; // 5 minutes
export const OAUTH_ACCESS_TTL_SECONDS = 3600; // 1 hour
export const OAUTH_REFRESH_TTL_SECONDS = 30 * 24 * 3600; // 30 days
export const REFRESH_REUSE_GRACE_MS = 15_000; // 15 seconds

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  scope: string;
  createdAt: string;
}

export interface OAuthGrantSummary {
  clientId: string;
  clientName: string;
  scopes: McpScope[];
  createdAt: string;
  lastExpiresAt: string;
}

export class OAuthError extends Error {
  constructor(
    public readonly errorCode:
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_grant'
      | 'unauthorized_client'
      | 'unsupported_grant_type'
      | 'invalid_scope'
      | 'access_denied',
    public readonly errorDescription: string,
    public readonly status: 400 | 401 = 400
  ) {
    super(errorDescription);
  }
}

export function isValidRedirectUri(rawUri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === 'https:') {
    return Boolean(parsed.hostname);
  }
  if (parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  }
  return false;
}

export function registerOAuthClient(
  db: Database.Database,
  input: {
    clientName: string;
    redirectUris: string[];
    grantTypes?: string[];
    tokenEndpointAuthMethod?: string;
    scope?: string;
  }
): { client: OAuthClientRecord; clientSecret?: string } {
  if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
    throw new OAuthError('invalid_request', 'redirect_uris deve conter ao menos uma URI válida');
  }
  for (const uri of input.redirectUris) {
    if (typeof uri !== 'string' || !isValidRedirectUri(uri)) {
      throw new OAuthError('invalid_request', `redirect_uri inválida ou insegura: ${String(uri)}`);
    }
  }

  const allowedGrants = new Set(['authorization_code', 'refresh_token']);
  const requestedGrants = input.grantTypes?.length ? input.grantTypes : ['authorization_code', 'refresh_token'];
  const grantTypes = requestedGrants.filter((g) => allowedGrants.has(g));
  if (!grantTypes.includes('authorization_code')) {
    throw new OAuthError('invalid_request', 'grant_types deve incluir authorization_code');
  }

  const authMethod =
    input.tokenEndpointAuthMethod === 'client_secret_post' || input.tokenEndpointAuthMethod === 'client_secret_basic'
      ? input.tokenEndpointAuthMethod
      : 'none';

  const clientId = `fc_client_${generateToken(16)}`;
  const clientSecret = authMethod === 'none' ? undefined : `fc_secret_${generateToken(24)}`;
  const clientSecretHash = clientSecret ? hashToken(clientSecret) : null;
  const scope = normalizeScopes(input.scope || 'designs:read designs:write').join(' ');
  const createdAt = new Date().toISOString();
  const clientName = (input.clientName || 'Agente MCP').trim().slice(0, 120);

  db.prepare(
    `INSERT INTO oauth_clients
      (client_id, client_secret_hash, client_name, redirect_uris, grant_types, token_endpoint_auth_method, scope, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    clientId,
    clientSecretHash,
    clientName,
    JSON.stringify(input.redirectUris),
    JSON.stringify(grantTypes),
    authMethod,
    scope,
    createdAt
  );

  return {
    client: {
      clientId,
      clientName,
      redirectUris: input.redirectUris,
      grantTypes,
      tokenEndpointAuthMethod: authMethod,
      scope,
      createdAt,
    },
    clientSecret,
  };
}

export function getOAuthClient(db: Database.Database, clientId: string): (OAuthClientRecord & { clientSecretHash: string | null }) | null {
  const row = db
    .prepare(
      `SELECT client_id, client_secret_hash, client_name, redirect_uris, grant_types, token_endpoint_auth_method, scope, created_at
       FROM oauth_clients
       WHERE client_id = ?`
    )
    .get(clientId) as
    | {
        client_id: string;
        client_secret_hash: string | null;
        client_name: string;
        redirect_uris: string;
        grant_types: string;
        token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
        scope: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  return {
    clientId: row.client_id,
    clientSecretHash: row.client_secret_hash,
    clientName: row.client_name,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
    grantTypes: JSON.parse(row.grant_types) as string[],
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    scope: row.scope,
    createdAt: row.created_at,
  };
}

export function validateRedirectUriMatch(client: OAuthClientRecord, redirectUri: string): boolean {
  return client.redirectUris.includes(redirectUri);
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(codeChallenge, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createAuthorizationCode(
  db: Database.Database,
  params: {
    clientId: string;
    userId: string;
    redirectUri: string;
    scopes: McpScope[];
    codeChallenge: string;
    codeChallengeMethod: string;
    resource?: string | null;
  }
): string {
  if (params.codeChallengeMethod !== 'S256' || !params.codeChallenge || params.codeChallenge.length < 32) {
    throw new OAuthError('invalid_request', 'PKCE com code_challenge_method=S256 é obrigatório');
  }

  const code = `fc_code_${generateToken(32)}`;
  const codeHash = hashToken(code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OAUTH_CODE_TTL_SECONDS * 1000).toISOString();

  db.prepare(
    `INSERT INTO oauth_auth_codes
      (code_hash, client_id, user_id, redirect_uri, scopes, code_challenge, code_challenge_method, resource, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'S256', ?, ?, ?)`
  ).run(
    codeHash,
    params.clientId,
    params.userId,
    params.redirectUri,
    normalizeScopes(params.scopes).join(' '),
    params.codeChallenge,
    params.resource || null,
    expiresAt,
    now.toISOString()
  );

  return code;
}

function verifyClientCredentials(
  client: OAuthClientRecord & { clientSecretHash: string | null },
  providedSecret?: string | null
): void {
  if (client.tokenEndpointAuthMethod === 'none') return;
  if (!providedSecret || !client.clientSecretHash) {
    throw new OAuthError('invalid_client', 'Credenciais do cliente inválidas', 401);
  }
  const actual = Buffer.from(hashToken(providedSecret), 'utf8');
  const expected = Buffer.from(client.clientSecretHash, 'utf8');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new OAuthError('invalid_client', 'Credenciais do cliente inválidas', 401);
  }
}

function issueTokenPair(
  db: Database.Database,
  params: {
    clientId: string;
    userId: string;
    scopes: McpScope[];
    familyId: string;
  }
): {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
  refreshHash: string;
} {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const accessToken = `${OAUTH_ACCESS_PREFIX}${generateToken(32)}`;
  const refreshToken = `${OAUTH_REFRESH_PREFIX}${generateToken(32)}`;
  const accessHash = hashToken(accessToken);
  const refreshHash = hashToken(refreshToken);
  const accessExpiresAt = new Date(now + OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
  const refreshExpiresAt = new Date(now + OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
  const scopeStr = normalizeScopes(params.scopes).join(' ');

  db.prepare(
    `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, family_id, scopes, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(accessHash, params.clientId, params.userId, params.familyId, scopeStr, accessExpiresAt, createdAt);

  db.prepare(
    `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, user_id, scopes, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(refreshHash, params.familyId, params.clientId, params.userId, scopeStr, refreshExpiresAt, createdAt);

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: scopeStr,
    refreshHash,
  };
}

export function revokeTokenFamily(db: Database.Database, familyId: string): void {
  const nowIso = new Date().toISOString();
  db.prepare('UPDATE oauth_access_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(nowIso, familyId);
  db.prepare('UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(nowIso, familyId);
}

export function exchangeAuthorizationCode(
  db: Database.Database,
  params: {
    clientId: string;
    clientSecret?: string | null;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }
): {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
} {
  const client = getOAuthClient(db, params.clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'Cliente OAuth desconhecido', 401);
  }
  verifyClientCredentials(client, params.clientSecret);

  const codeHash = hashToken(params.code);
  const row = db
    .prepare(
      `SELECT code_hash, client_id, user_id, redirect_uri, scopes, code_challenge, family_id, expires_at, consumed_at
       FROM oauth_auth_codes
       WHERE code_hash = ?`
    )
    .get(codeHash) as
    | {
        code_hash: string;
        client_id: string;
        user_id: string;
        redirect_uri: string;
        scopes: string;
        code_challenge: string;
        family_id: string | null;
        expires_at: string;
        consumed_at: string | null;
      }
    | undefined;

  if (!row || row.client_id !== params.clientId || row.redirect_uri !== params.redirectUri) {
    throw new OAuthError('invalid_grant', 'Código de autorização inválido');
  }
  if (row.consumed_at) {
    if (row.family_id) {
      revokeTokenFamily(db, row.family_id);
    }
    throw new OAuthError('invalid_grant', 'Código de autorização já utilizado; sessão revogada por segurança');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new OAuthError('invalid_grant', 'Código de autorização expirado');
  }
  if (!verifyPkceS256(params.codeVerifier, row.code_challenge)) {
    throw new OAuthError('invalid_grant', 'Falha na validação PKCE (code_verifier inválido)');
  }

  const familyId = generateId();
  const tx = db.transaction(() => {
    const consumeRes = db
      .prepare('UPDATE oauth_auth_codes SET consumed_at = ?, family_id = ? WHERE code_hash = ? AND consumed_at IS NULL')
      .run(new Date().toISOString(), familyId, codeHash);
    if (consumeRes.changes === 0) {
      throw new OAuthError('invalid_grant', 'Código de autorização já utilizado');
    }
    return issueTokenPair(db, {
      clientId: client.clientId,
      userId: row.user_id,
      scopes: normalizeScopes(row.scopes),
      familyId,
    });
  });

  const issued = tx();
  return {
    access_token: issued.access_token,
    token_type: issued.token_type,
    expires_in: issued.expires_in,
    refresh_token: issued.refresh_token,
    scope: issued.scope,
  };
}

export function exchangeRefreshToken(
  db: Database.Database,
  params: {
    clientId: string;
    clientSecret?: string | null;
    refreshToken: string;
    requestedScope?: string | null;
  }
): {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
} {
  const client = getOAuthClient(db, params.clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'Cliente OAuth desconhecido', 401);
  }
  verifyClientCredentials(client, params.clientSecret);

  const tokenHash = hashToken(params.refreshToken);
  const row = db
    .prepare(
      `SELECT token_hash, family_id, client_id, user_id, scopes, expires_at, rotated_at, revoked_at
       FROM oauth_refresh_tokens
       WHERE token_hash = ?`
    )
    .get(tokenHash) as
    | {
        token_hash: string;
        family_id: string;
        client_id: string;
        user_id: string;
        scopes: string;
        expires_at: string;
        rotated_at: string | null;
        revoked_at: string | null;
      }
    | undefined;

  if (!row || row.client_id !== params.clientId) {
    throw new OAuthError('invalid_grant', 'Refresh token inválido');
  }
  if (row.revoked_at) {
    throw new OAuthError('invalid_grant', 'Refresh token revogado');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new OAuthError('invalid_grant', 'Refresh token expirado');
  }

  // Reuse detection with grace window for concurrent network retries
  if (row.rotated_at) {
    const elapsedMs = Date.now() - new Date(row.rotated_at).getTime();
    if (elapsedMs > REFRESH_REUSE_GRACE_MS) {
      revokeTokenFamily(db, row.family_id);
      throw new OAuthError('invalid_grant', 'Reuso de refresh token detectado; sessão revogada por segurança');
    }
    throw new OAuthError('invalid_grant', 'Refresh token já rotacionado; utilize o token mais recente');
  }

  const grantedScopes = normalizeScopes(row.scopes);
  let targetScopes = grantedScopes;
  if (params.requestedScope) {
    const requested = normalizeScopes(params.requestedScope);
    const invalid = requested.some((s) => !grantedScopes.includes(s));
    if (invalid) {
      throw new OAuthError('invalid_scope', 'Escopo solicitado excede a concessão original');
    }
    targetScopes = requested;
  }

  const tx = db.transaction(() => {
    const issued = issueTokenPair(db, {
      clientId: client.clientId,
      userId: row.user_id,
      scopes: targetScopes,
      familyId: row.family_id,
    });
    db.prepare(
      `UPDATE oauth_refresh_tokens
       SET rotated_at = ?, replaced_by_hash = ?
       WHERE token_hash = ?`
    ).run(new Date().toISOString(), issued.refreshHash, tokenHash);
    return issued;
  });

  const issued = tx();
  return {
    access_token: issued.access_token,
    token_type: issued.token_type,
    expires_in: issued.expires_in,
    refresh_token: issued.refresh_token,
    scope: issued.scope,
  };
}

export function revokeOAuthToken(db: Database.Database, token: string): void {
  if (!token) return;
  const tokenHash = hashToken(token);
  const nowIso = new Date().toISOString();

  if (token.startsWith(OAUTH_REFRESH_PREFIX)) {
    const row = db
      .prepare('SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ?')
      .get(tokenHash) as { family_id: string } | undefined;
    if (row) {
      revokeTokenFamily(db, row.family_id);
    }
    return;
  }

  if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
    db.prepare('UPDATE oauth_access_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?').run(
      nowIso,
      tokenHash
    );
  }
}

export function listOAuthClients(db: Database.Database): OAuthClientRecord[] {
  const rows = db
    .prepare(
      `SELECT client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method, scope, created_at
       FROM oauth_clients
       ORDER BY created_at DESC`
    )
    .all() as Array<{
    client_id: string;
    client_name: string;
    redirect_uris: string;
    grant_types: string;
    token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
    scope: string;
    created_at: string;
  }>;

  return rows.map((row) => ({
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
    grantTypes: JSON.parse(row.grant_types) as string[],
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    scope: row.scope,
    createdAt: row.created_at,
  }));
}

export function deleteOAuthClient(db: Database.Database, clientId: string): boolean {
  const res = db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(clientId);
  return res.changes > 0;
}

export function listUserOAuthGrants(db: Database.Database, userId: string): OAuthGrantSummary[] {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT c.client_id, c.client_name,
              MAX(r.scopes) AS scopes,
              MIN(r.created_at) AS created_at,
              MAX(r.expires_at) AS last_expires_at
       FROM oauth_refresh_tokens r
       JOIN oauth_clients c ON c.client_id = r.client_id
       WHERE r.user_id = ? AND r.revoked_at IS NULL AND r.expires_at > ?
       GROUP BY c.client_id, c.client_name
       ORDER BY created_at DESC`
    )
    .all(userId, nowIso) as Array<{
    client_id: string;
    client_name: string;
    scopes: string;
    created_at: string;
    last_expires_at: string;
  }>;

  return rows.map((row) => ({
    clientId: row.client_id,
    clientName: row.client_name,
    scopes: normalizeScopes(row.scopes),
    createdAt: row.created_at,
    lastExpiresAt: row.last_expires_at,
  }));
}

export function revokeUserOAuthClient(db: Database.Database, userId: string, clientId: string): boolean {
  const nowIso = new Date().toISOString();
  const r1 = db
    .prepare(
      `UPDATE oauth_access_tokens
       SET revoked_at = COALESCE(revoked_at, ?)
       WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL`
    )
    .run(nowIso, userId, clientId);
  const r2 = db
    .prepare(
      `UPDATE oauth_refresh_tokens
       SET revoked_at = COALESCE(revoked_at, ?)
       WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL`
    )
    .run(nowIso, userId, clientId);
  return r1.changes > 0 || r2.changes > 0;
}
