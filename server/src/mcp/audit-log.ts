import type Database from 'better-sqlite3';
import { generateId } from '../auth/service.js';

const RETENTION_DAYS = 14;
const MAX_LOG_ROWS = 10_000;
let writeCounter = 0;

export interface McpAuditLogInput {
  eventType?: 'request' | 'lifecycle';
  userId?: string | null;
  userEmail?: string | null;
  tokenType?: 'pat' | 'oauth' | null;
  clientId?: string | null;
  sessionId?: string | null;
  httpMethod?: string | null;
  rpcMethod?: string | null;
  toolName?: string | null;
  commandId?: string | null;
  httpStatus?: number | null;
  rpcErrorCode?: number | null;
  isError?: boolean;
  errorMessage?: string | null;
  durationMs?: number | null;
  responseBytes?: number | null;
}

export interface McpAuditLogRecord {
  id: string;
  createdAt: string;
  eventType: string;
  userId: string | null;
  userEmail: string | null;
  tokenType: string | null;
  clientId: string | null;
  sessionId: string | null;
  httpMethod: string | null;
  rpcMethod: string | null;
  toolName: string | null;
  commandId: string | null;
  httpStatus: number | null;
  rpcErrorCode: number | null;
  isError: boolean;
  errorMessage: string | null;
  durationMs: number | null;
  responseBytes: number | null;
}

export interface McpAuditSummary {
  total: number;
  errors: number;
  avgDurationMs: number;
  totalBytes: number;
  topErrors: Array<{ message: string; count: number }>;
}

function truncateText(value: string | null | undefined, maxLen = 1000): string | null {
  if (!value) return null;
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
}

export function pruneMcpAuditLogs(db: Database.Database): void {
  const cutoffIso = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('DELETE FROM mcp_audit_logs WHERE created_at < ?').run(cutoffIso);
  db.prepare(
    `DELETE FROM mcp_audit_logs
     WHERE id IN (
       SELECT id FROM mcp_audit_logs
       ORDER BY created_at DESC
       LIMIT -1 OFFSET ?
     )`
  ).run(MAX_LOG_ROWS);
}

export function recordMcpAuditLog(db: Database.Database, input: McpAuditLogInput): void {
  const id = generateId();
  const createdAt = new Date().toISOString();
  const eventType = input.eventType || 'request';
  const isError = Boolean(input.isError);
  const errorMessage = truncateText(input.errorMessage);

  try {
    db.prepare(
      `INSERT INTO mcp_audit_logs (
        id, created_at, event_type, user_id, user_email, token_type, client_id, session_id,
        http_method, rpc_method, tool_name, command_id, http_status, rpc_error_code,
        is_error, error_message, duration_ms, response_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      createdAt,
      eventType,
      input.userId ?? null,
      input.userEmail ?? null,
      input.tokenType ?? null,
      input.clientId ?? null,
      input.sessionId ?? null,
      input.httpMethod ?? null,
      input.rpcMethod ?? null,
      input.toolName ?? null,
      input.commandId ?? null,
      input.httpStatus ?? null,
      input.rpcErrorCode ?? null,
      isError ? 1 : 0,
      errorMessage,
      input.durationMs ?? null,
      input.responseBytes ?? null
    );

    writeCounter++;
    if (writeCounter % 200 === 0) {
      pruneMcpAuditLogs(db);
    }
  } catch (err) {
    process.stderr.write(`[mcp-audit] failed to persist audit log: ${String(err)}\n`);
  }

  if (process.env.NODE_ENV !== 'test') {
    const line = JSON.stringify({
      ts: createdAt,
      type: eventType,
      user: input.userEmail || input.userId || null,
      client: input.clientId || null,
      session: input.sessionId ? input.sessionId.slice(0, 8) : null,
      http: input.httpMethod || null,
      rpc: input.rpcMethod || null,
      tool: input.toolName || null,
      cmd: input.commandId || null,
      status: input.httpStatus ?? null,
      rpcErr: input.rpcErrorCode ?? null,
      isError,
      err: errorMessage,
      ms: input.durationMs ?? null,
      bytes: input.responseBytes ?? null,
    });
    process.stdout.write(`[mcp-audit] ${line}\n`);
  }
}

export function queryMcpAuditLogs(
  db: Database.Database,
  options: {
    userId?: string | null;
    onlyErrors?: boolean;
    tool?: string | null;
    sessionId?: string | null;
    limit?: number;
  }
): { summary: McpAuditSummary; logs: McpAuditLogRecord[] } {
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const where: string[] = [];
  const bindings: unknown[] = [];

  if (options.userId) {
    where.push('user_id = ?');
    bindings.push(options.userId);
  }
  if (options.onlyErrors) {
    where.push('is_error = 1');
  }
  if (options.tool) {
    where.push('(tool_name = ? OR command_id = ? OR rpc_method = ?)');
    bindings.push(options.tool, options.tool, options.tool);
  }
  if (options.sessionId) {
    where.push('session_id = ?');
    bindings.push(options.sessionId);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const summaryWhere: string[] = [];
  const summaryBindings: unknown[] = [];
  if (options.userId) {
    summaryWhere.push('user_id = ?');
    summaryBindings.push(options.userId);
  }
  const summaryWhereClause = summaryWhere.length > 0 ? `WHERE ${summaryWhere.join(' AND ')}` : '';

  const agg = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(AVG(duration_ms), 0) AS avg_duration_ms,
              COALESCE(SUM(response_bytes), 0) AS total_bytes
       FROM mcp_audit_logs
       ${summaryWhereClause}`
    )
    .get(...summaryBindings) as {
    total: number;
    errors: number;
    avg_duration_ms: number;
    total_bytes: number;
  };

  const topErrorsWhere = options.userId
    ? 'WHERE user_id = ? AND is_error = 1 AND error_message IS NOT NULL'
    : 'WHERE is_error = 1 AND error_message IS NOT NULL';
  const topErrorRows = db
    .prepare(
      `SELECT error_message AS message, COUNT(*) AS count
       FROM mcp_audit_logs
       ${topErrorsWhere}
       GROUP BY error_message
       ORDER BY count DESC
       LIMIT 5`
    )
    .all(...summaryBindings) as Array<{ message: string; count: number }>;

  const rows = db
    .prepare(
      `SELECT id, created_at, event_type, user_id, user_email, token_type, client_id, session_id,
              http_method, rpc_method, tool_name, command_id, http_status, rpc_error_code,
              is_error, error_message, duration_ms, response_bytes
       FROM mcp_audit_logs
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(...bindings, limit) as Array<{
    id: string;
    created_at: string;
    event_type: string;
    user_id: string | null;
    user_email: string | null;
    token_type: string | null;
    client_id: string | null;
    session_id: string | null;
    http_method: string | null;
    rpc_method: string | null;
    tool_name: string | null;
    command_id: string | null;
    http_status: number | null;
    rpc_error_code: number | null;
    is_error: number;
    error_message: string | null;
    duration_ms: number | null;
    response_bytes: number | null;
  }>;

  return {
    summary: {
      total: agg.total,
      errors: agg.errors,
      avgDurationMs: Math.round(agg.avg_duration_ms || 0),
      totalBytes: agg.total_bytes || 0,
      topErrors: topErrorRows,
    },
    logs: rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      eventType: r.event_type,
      userId: r.user_id,
      userEmail: r.user_email,
      tokenType: r.token_type,
      clientId: r.client_id,
      sessionId: r.session_id,
      httpMethod: r.http_method,
      rpcMethod: r.rpc_method,
      toolName: r.tool_name,
      commandId: r.command_id,
      httpStatus: r.http_status,
      rpcErrorCode: r.rpc_error_code,
      isError: r.is_error === 1,
      errorMessage: r.error_message,
      durationMs: r.duration_ms,
      responseBytes: r.response_bytes,
    })),
  };
}

export function clearMcpAuditLogs(db: Database.Database): number {
  const res = db.prepare('DELETE FROM mcp_audit_logs').run();
  return res.changes;
}
