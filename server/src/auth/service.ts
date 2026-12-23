import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type Database from 'better-sqlite3';
import type { TeamRole } from '../db/index.js';
import type { FigcraftAccess } from '../figcraft/bridge.js';

export const SESSION_COOKIE_NAME = 'figcraft_hub_session';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  isSuperadmin: boolean;
  createdAt: string;
}

export function generateId(): string {
  return crypto.randomUUID();
}

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'team';
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

export function createSession(db: Database.Database, userId: string, ttlDays: number): { token: string; expiresAt: string } {
  const token = generateToken(32);
  const tokenHash = hashToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).run(tokenHash, userId, expiresAt, now.toISOString());
  return { token, expiresAt };
}

export function getUserBySessionToken(db: Database.Database, token: string): AuthUser | null {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.is_superadmin, u.created_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash) as
    | {
        id: string;
        name: string;
        email: string;
        is_superadmin: number;
        created_at: string;
        expires_at: string;
      }
    | undefined;

  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    email: row.email,
    isSuperadmin: row.is_superadmin === 1,
    createdAt: row.created_at,
  };
}

export function deleteSession(db: Database.Database, token: string): void {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function getTeamMemberRole(db: Database.Database, teamId: string, userId: string): TeamRole | null {
  const row = db
    .prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?')
    .get(teamId, userId) as { role: TeamRole } | undefined;
  return row ? row.role : null;
}

export function canManageTeam(role: TeamRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

export function canEditFiles(role: TeamRole | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

export function roleToFigcraftAccess(role: TeamRole): FigcraftAccess {
  if (role === 'owner' || role === 'admin' || role === 'editor') return 'edit';
  if (role === 'commenter') return 'comment';
  return 'view';
}
