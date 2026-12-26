import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpScope } from '../auth/tokens.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpUpstreamTransport {
  send(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): Promise<void>;
}

export interface McpSession {
  id: string;
  userId: string;
  userEmail?: string;
  clientId?: string;
  scopes: McpScope[];
  sandboxDir: string;
  upstream: McpUpstreamTransport;
  lastActivityAt: number;
  initialized: boolean;
  sseClosers: Set<() => void>;
  openedLinks: Array<{ figcraftFileId: string; linkId: string }>;
  activeFileId?: string;
  activeFileAccess?: 'view' | 'comment' | 'edit';
}

export interface SessionLifecycleEvent {
  event:
    | 'session_created'
    | 'session_evicted_lru'
    | 'session_expired_ttl'
    | 'session_closed_by_client'
    | 'session_process_exit';
  sessionId: string;
  userId: string;
  userEmail?: string;
  clientId?: string;
  isError?: boolean;
  detail?: string;
}

export type UpstreamFactory = (params: {
  sessionId: string;
  sandboxDir: string;
  wsPublicUrl: string;
  cliBin: string;
  onUnexpectedExit?: (info: { code: number | null; signal: NodeJS.Signals | null; recentStderr: string }) => void;
}) => McpUpstreamTransport;

class StdioFigcraftProcess implements McpUpstreamTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;
  private buffer = '';
  private recentStderr: string[] = [];
  private closed = false;
  private intentionallyClosed = false;

  constructor(
    cliBin: string,
    sandboxDir: string,
    wsPublicUrl: string,
    onUnexpectedExit?: (info: { code: number | null; signal: NodeJS.Signals | null; recentStderr: string }) => void
  ) {
    this.child = spawn(
      cliBin,
      [
        'mcp',
        '--headless',
        '--no-system-fonts',
        '--automation-read-root',
        sandboxDir,
        '--automation-write-root',
        sandboxDir,
        '--automation-allow-server',
        wsPublicUrl,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          FIGCRAFT_NO_SYSTEM_FONTS: '1',
        },
      }
    );

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          this.handleLine(line);
        }
        idx = this.buffer.indexOf('\n');
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      process.stderr.write(`[figcraft-mcp-worker] ${chunk}`);
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) {
          this.recentStderr.push(trimmed);
          if (this.recentStderr.length > 10) this.recentStderr.shift();
        }
      }
    });

    this.child.on('exit', (code, signal) => {
      this.closed = true;
      const err = new Error(`Processo figcraft-cli encerrado (code=${String(code)}, signal=${String(signal)})`);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      if (!this.intentionallyClosed && onUnexpectedExit) {
        onUnexpectedExit({ code, signal, recentStderr: this.recentStderr.join(' | ') });
      }
    });

    this.child.on('error', (err) => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    });
  }

  private handleLine(line: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(parsed.id);
        entry.resolve(parsed);
      }
    }
  }

  send(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    if (this.closed) {
      return Promise.reject(new Error('Sessão MCP headless já encerrada'));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout aguardando resposta MCP para ${method}`));
      }, 60_000);

      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const payload = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.intentionallyClosed = true;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Sessão MCP encerrada'));
    }
    this.pending.clear();
    try {
      this.child.stdin.end();
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

export class McpSessionManager {
  private readonly sessions = new Map<string, McpSession>();
  private readonly sweepTimer: NodeJS.Timeout;
  private readonly sessionTtlMs: number;
  private readonly maxSessions: number;
  private readonly cliBin: string;
  private readonly wsPublicUrl: string;
  private readonly upstreamFactory: UpstreamFactory;
  private onDestroyCallback?: (session: McpSession) => Promise<void>;
  private onLifecycleCallback?: (event: SessionLifecycleEvent) => void;

  constructor(options: {
    cliBin: string;
    wsPublicUrl: string;
    sessionTtlMinutes: number;
    maxSessions: number;
    upstreamFactory?: UpstreamFactory;
    onDestroy?: (session: McpSession) => Promise<void>;
    onLifecycleEvent?: (event: SessionLifecycleEvent) => void;
  }) {
    this.cliBin = options.cliBin;
    this.wsPublicUrl = options.wsPublicUrl;
    this.sessionTtlMs = options.sessionTtlMinutes * 60 * 1000;
    this.maxSessions = options.maxSessions;
    this.onDestroyCallback = options.onDestroy;
    this.onLifecycleCallback = options.onLifecycleEvent;
    this.upstreamFactory =
      options.upstreamFactory ||
      (({ cliBin, sandboxDir, wsPublicUrl, onUnexpectedExit }) =>
        new StdioFigcraftProcess(cliBin, sandboxDir, wsPublicUrl, onUnexpectedExit));

    this.sweepTimer = setInterval(() => {
      void this.sweepExpired();
    }, 60_000);
    this.sweepTimer.unref();
  }

  setOnDestroy(cb: (session: McpSession) => Promise<void>): void {
    this.onDestroyCallback = cb;
  }

  setOnLifecycleEvent(cb: (event: SessionLifecycleEvent) => void): void {
    this.onLifecycleCallback = cb;
  }

  private emitLifecycle(event: SessionLifecycleEvent): void {
    if (!this.onLifecycleCallback) return;
    try {
      this.onLifecycleCallback(event);
    } catch (err) {
      process.stderr.write(`[figcraft-mcp] error in lifecycle listener: ${String(err)}\n`);
    }
  }

  private findOldestSessionId(filterUserId?: string): string | null {
    let oldestId: string | null = null;
    let oldestActivity = Number.POSITIVE_INFINITY;
    for (const [id, session] of this.sessions) {
      if (filterUserId && session.userId !== filterUserId) continue;
      if (session.lastActivityAt < oldestActivity) {
        oldestActivity = session.lastActivityAt;
        oldestId = id;
      }
    }
    return oldestId;
  }

  async createSession(
    userId: string,
    scopes: McpScope[],
    meta?: { userEmail?: string; clientId?: string }
  ): Promise<McpSession> {
    await this.sweepExpired();

    // Evict oldest session for the same user when a stateless client opens many sessions without DELETE /mcp
    const maxPerUser = Math.max(1, Math.min(4, this.maxSessions));
    let userCount = 0;
    for (const session of this.sessions.values()) {
      if (session.userId === userId) userCount++;
    }
    while (userCount >= maxPerUser) {
      const victimId = this.findOldestSessionId(userId);
      if (!victimId) break;
      await this.destroySession(victimId, 'evicted_lru_user');
      userCount--;
    }

    // Evict global LRU session if container capacity is still full
    while (this.sessions.size >= this.maxSessions) {
      const victimId = this.findOldestSessionId();
      if (!victimId) break;
      await this.destroySession(victimId, 'evicted_lru_global');
    }

    const id = crypto.randomUUID();
    const sandboxDir = path.join(os.tmpdir(), 'figcraft-mcp', id);
    await fs.mkdir(sandboxDir, { recursive: true });

    const upstream = this.upstreamFactory({
      sessionId: id,
      sandboxDir,
      wsPublicUrl: this.wsPublicUrl,
      cliBin: this.cliBin,
      onUnexpectedExit: ({ code, signal, recentStderr }) => {
        this.emitLifecycle({
          event: 'session_process_exit',
          sessionId: id,
          userId,
          userEmail: meta?.userEmail,
          clientId: meta?.clientId,
          isError: true,
          detail: `figcraft-cli exited unexpectedly (code=${String(code)}, signal=${String(signal)})${recentStderr ? `: ${recentStderr}` : ''}`,
        });
      },
    });

    const session: McpSession = {
      id,
      userId,
      userEmail: meta?.userEmail,
      clientId: meta?.clientId,
      scopes,
      sandboxDir,
      upstream,
      lastActivityAt: Date.now(),
      initialized: false,
      sseClosers: new Set(),
      openedLinks: [],
    };
    this.sessions.set(id, session);
    this.emitLifecycle({
      event: 'session_created',
      sessionId: id,
      userId,
      userEmail: meta?.userEmail,
      clientId: meta?.clientId,
    });
    return session;
  }

  getSession(sessionId: string, userId: string): McpSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.userId !== userId) return null;
    if (Date.now() - session.lastActivityAt > this.sessionTtlMs) {
      void this.destroySession(sessionId, 'expired_ttl');
      return null;
    }
    session.lastActivityAt = Date.now();
    return session;
  }

  async destroySession(
    sessionId: string,
    reason: 'client_delete' | 'evicted_lru_user' | 'evicted_lru_global' | 'expired_ttl' | 'init_failed' | 'shutdown' = 'client_delete'
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);

    if (reason === 'evicted_lru_user' || reason === 'evicted_lru_global') {
      this.emitLifecycle({
        event: 'session_evicted_lru',
        sessionId,
        userId: session.userId,
        userEmail: session.userEmail,
        clientId: session.clientId,
        detail: reason === 'evicted_lru_user' ? 'Per-user LRU limit reached' : 'Global LRU limit reached',
      });
    } else if (reason === 'expired_ttl') {
      this.emitLifecycle({
        event: 'session_expired_ttl',
        sessionId,
        userId: session.userId,
        userEmail: session.userEmail,
        clientId: session.clientId,
      });
    } else if (reason === 'client_delete') {
      this.emitLifecycle({
        event: 'session_closed_by_client',
        sessionId,
        userId: session.userId,
        userEmail: session.userEmail,
        clientId: session.clientId,
      });
    }

    for (const closeSse of session.sseClosers) {
      try {
        closeSse();
      } catch {
        // ignore
      }
    }
    session.sseClosers.clear();

    await session.upstream.close().catch((err: unknown) => {
      process.stderr.write(`[figcraft-mcp] error closing upstream for session ${sessionId}: ${String(err)}\n`);
    });
    if (this.onDestroyCallback && session.openedLinks.length > 0) {
      await this.onDestroyCallback(session).catch((err: unknown) => {
        process.stderr.write(`[figcraft-mcp] error in onDestroy for session ${sessionId}: ${String(err)}\n`);
      });
    }
    session.openedLinks.length = 0;
    await fs.rm(session.sandboxDir, { recursive: true, force: true }).catch((err: unknown) => {
      process.stderr.write(`[figcraft-mcp] error cleaning sandbox ${session.sandboxDir}: ${String(err)}\n`);
    });
    return true;
  }

  async sweepExpired(): Promise<void> {
    const now = Date.now();
    const expired: string[] = [];
    for (const [id, session] of this.sessions) {
      if (now - session.lastActivityAt > this.sessionTtlMs) {
        expired.push(id);
      }
    }
    for (const id of expired) {
      await this.destroySession(id, 'expired_ttl');
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.sweepTimer);
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.destroySession(id, 'shutdown');
    }
  }
}
