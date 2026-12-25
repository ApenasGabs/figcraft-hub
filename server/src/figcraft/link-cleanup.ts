import type Database from 'better-sqlite3';
import type { FigcraftBridge } from './bridge.js';

export type LinkPurpose = 'session' | 'mcp' | 'share';

interface ActiveLinkRow {
  id: string;
  figcraft_file_id: string;
  figcraft_link_id: string;
}

async function revokeRows(db: Database.Database, bridge: FigcraftBridge, rows: ActiveLinkRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const markRevoked = db.prepare('UPDATE active_links SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?');
  let revokedCount = 0;

  for (const row of rows) {
    try {
      await bridge.revokeLink(row.figcraft_file_id, row.figcraft_link_id);
      revokedCount++;
    } catch (err) {
      process.stderr.write(
        `[figcraft-hub] failed to revoke link ${row.figcraft_link_id} on ${row.figcraft_file_id}: ${String(err)}\n`
      );
    }
    markRevoked.run(nowIso, row.id);
  }

  return revokedCount;
}

export async function recycleExpiredLinks(
  db: Database.Database,
  bridge: FigcraftBridge,
  fileId: string
): Promise<number> {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT id, figcraft_file_id, figcraft_link_id
       FROM active_links
       WHERE file_id = ? AND revoked_at IS NULL AND expires_at <= ?`
    )
    .all(fileId, nowIso) as ActiveLinkRow[];
  return revokeRows(db, bridge, rows);
}

export async function recycleSessionLinks(
  db: Database.Database,
  bridge: FigcraftBridge,
  params: { fileId: string; userId: string; purpose: 'session' | 'mcp' }
): Promise<number> {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT id, figcraft_file_id, figcraft_link_id
       FROM active_links
       WHERE file_id = ?
         AND revoked_at IS NULL
         AND ((user_id = ? AND purpose = ?) OR expires_at <= ?)`
    )
    .all(params.fileId, params.userId, params.purpose, nowIso) as ActiveLinkRow[];
  return revokeRows(db, bridge, rows);
}

export async function revokeLinksByIds(
  db: Database.Database,
  bridge: FigcraftBridge,
  links: Array<{ figcraftFileId: string; linkId: string }>
): Promise<number> {
  if (links.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const markRevoked = db.prepare(
    'UPDATE active_links SET revoked_at = COALESCE(revoked_at, ?) WHERE figcraft_file_id = ? AND figcraft_link_id = ?'
  );
  let revokedCount = 0;

  for (const link of links) {
    try {
      await bridge.revokeLink(link.figcraftFileId, link.linkId);
      revokedCount++;
    } catch (err) {
      process.stderr.write(
        `[figcraft-hub] failed to revoke MCP session link ${link.linkId} on ${link.figcraftFileId}: ${String(err)}\n`
      );
    }
    markRevoked.run(nowIso, link.figcraftFileId, link.linkId);
  }

  return revokedCount;
}
