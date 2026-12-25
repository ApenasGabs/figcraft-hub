import type Database from 'better-sqlite3';
import { generateId, generateToken, hashToken, type AuthUser } from './service.js';

export const MCP_SCOPES = ['designs:read', 'designs:write'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export const PAT_PREFIX = 'fc_pat_';
export const OAUTH_ACCESS_PREFIX = 'fc_at_';
export const OAUTH_REFRESH_PREFIX = 'fc_rt_';

export interface ApiTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: McpScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface BearerAuthContext {
  user: AuthUser;
  scopes: McpScope[];
  tokenType: 'pat' | 'oauth';
  tokenId?: string;
  clientId?: string;
}

export function normalizeScopes(input?: string | string[] | null): McpScope[] {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const set = new Set<McpScope>();
  for (const item of rawList) {
    if (item === 'designs:read' || item === 'designs:write') {
      set.add(item);
    }
  }
  if (set.has('designs:write')) {
    set.add('designs:read');
  }
  if (set.size === 0) {
    set.add('designs:read');
  }
  return MCP_SCOPES.filter((scope) => set.has(scope));
}

export function hasScope(scopes: McpScope[], required: McpScope): boolean {
  return scopes.includes(required);
}

export function createApiToken(
  db: Database.Database,
  params: {
    userId: string;
    name: string;
    scopes: McpScope[];
    expiresInDays?: number | null;
  }
): { token: string; record: ApiTokenRecord } {
  const id = generateId();
  const normalizedScopes = normalizeScopes(params.scopes);
  const rawToken = `${PAT_PREFIX}${generateToken(32)}`;
  const tokenPrefix = rawToken.slice(0, 14);
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt =
    typeof params.expiresInDays === 'number' && params.expiresInDays > 0
      ? new Date(now.getTime() + params.expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null;

  db.prepare(
    `INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, scopes, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, params.userId, params.name.trim(), tokenPrefix, tokenHash, normalizedScopes.join(' '), expiresAt, createdAt);

  return {
    token: rawToken,
    record: {
      id,
      name: params.name.trim(),
      tokenPrefix,
      scopes: normalizedScopes,
      expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      createdAt,
    },
  };
}

export function listApiTokens(db: Database.Database, userId: string): ApiTokenRecord[] {
  const rows = db
    .prepare(
      `SELECT id, name, token_prefix, scopes, expires_at, last_used_at, revoked_at, created_at
       FROM api_tokens
       WHERE user_id = ?
       ORDER BY created_at DESC`
    )
    .all(userId) as Array<{
    id: string;
    name: string;
    token_prefix: string;
    scopes: string;
    expires_at: string | null;
    last_used_at: string | null;
    revoked_at: string | null;
    created_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: normalizeScopes(row.scopes),
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  }));
}

export function revokeApiToken(db: Database.Database, userId: string, tokenId: string): boolean {
  const res = db
    .prepare(
      `UPDATE api_tokens
       SET revoked_at = ?
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
    )
    .run(new Date().toISOString(), tokenId, userId);
  return res.changes > 0;
}

export function authenticateBearerToken(db: Database.Database, rawToken: string): BearerAuthContext | null {
  const token = rawToken.trim();
  if (!token) return null;

  const tokenHash = hashToken(token);
  const nowMs = Date.now();

  if (token.startsWith(PAT_PREFIX)) {
    const row = db
      .prepare(
        `SELECT t.id AS token_id, t.scopes, t.expires_at, t.revoked_at,
                u.id, u.name, u.email, u.is_superadmin, u.created_at
         FROM api_tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          token_id: string;
          scopes: string;
          expires_at: string | null;
          revoked_at: string | null;
          id: string;
          name: string;
          email: string;
          is_superadmin: number;
          created_at: string;
        }
      | undefined;

    if (!row || row.revoked_at) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= nowMs) return null;

    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), row.token_id);

    return {
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        isSuperadmin: row.is_superadmin === 1,
        createdAt: row.created_at,
      },
      scopes: normalizeScopes(row.scopes),
      tokenType: 'pat',
      tokenId: row.token_id,
    };
  }

  if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
    const row = db
      .prepare(
        `SELECT a.client_id, a.scopes, a.expires_at, a.revoked_at,
                u.id, u.name, u.email, u.is_superadmin, u.created_at
         FROM oauth_access_tokens a
         JOIN users u ON u.id = a.user_id
         WHERE a.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes: string;
          expires_at: string;
          revoked_at: string | null;
          id: string;
          name: string;
          email: string;
          is_superadmin: number;
          created_at: string;
        }
      | undefined;

    if (!row || row.revoked_at) return null;
    if (new Date(row.expires_at).getTime() <= nowMs) return null;

    return {
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        isSuperadmin: row.is_superadmin === 1,
        createdAt: row.created_at,
      },
      scopes: normalizeScopes(row.scopes),
      tokenType: 'oauth',
      clientId: row.client_id,
    };
  }

  return null;
}
