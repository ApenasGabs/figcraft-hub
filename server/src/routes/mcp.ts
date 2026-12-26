import { Hono } from 'hono';
import type { AppEnv } from '../app.js';
import { authenticateBearerToken, type BearerAuthContext } from '../auth/tokens.js';
import { recordMcpAuditLog } from '../mcp/audit-log.js';
import { executeHubTool, HUB_TOOL_DEFINITIONS, isHubTool } from '../mcp/hub-tools.js';
import { assertToolCallAllowed, isToolVisibleForScopes } from '../mcp/policy.js';
import type { JsonRpcRequest, JsonRpcResponse, McpSessionManager } from '../mcp/session-manager.js';

function extractResponseErrorInfo(res: JsonRpcResponse | null): {
  isError: boolean;
  rpcErrorCode: number | null;
  errorMessage: string | null;
} {
  if (!res) return { isError: false, rpcErrorCode: null, errorMessage: null };
  if (res.error) {
    return { isError: true, rpcErrorCode: res.error.code, errorMessage: res.error.message };
  }
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  if (result?.isError) {
    const firstText = result.content?.find((item) => typeof item.text === 'string')?.text;
    return { isError: true, rpcErrorCode: null, errorMessage: firstText || 'Tool returned isError=true' };
  }
  return { isError: false, rpcErrorCode: null, errorMessage: null };
}

function extractBearerHeader(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function unauthorizedResponse(c: {
  get: (k: 'config') => AppEnv['Variables']['config'];
  header: (k: string, v: string) => void;
  json: (body: unknown, status: 401) => Response;
}) {
  const config = c.get('config');
  c.header(
    'WWW-Authenticate',
    `Bearer realm="figcraft-hub", resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource", scope="designs:read designs:write"`
  );
  return c.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32001,
        message: 'Autenticação Bearer obrigatória (PAT ou OAuth 2.1)',
      },
    },
    401
  );
}

export function createMcpRoutes(sessionManager: McpSessionManager) {
  const router = new Hono<AppEnv>();

  async function handleJsonRpcMessage(
    msg: JsonRpcRequest,
    auth: BearerAuthContext,
    sessionIdHeader: string | undefined,
    deps: {
      db: AppEnv['Variables']['db'];
      config: AppEnv['Variables']['config'];
      bridge: AppEnv['Variables']['bridge'];
    }
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string; status?: 200 | 202 | 400 | 404 | 503 }> {
    const id = msg.id ?? null;
    const isNotification = msg.id === undefined;

    if (msg.method === 'initialize') {
      let session;
      try {
        session = await sessionManager.createSession(auth.user.id, auth.scopes, {
          userEmail: auth.user.email,
          clientId: auth.clientId,
        });
      } catch (err) {
        return {
          status: 503,
          response: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : 'Não foi possível criar sessão MCP',
            },
          },
        };
      }

      try {
        const upstreamInit = await session.upstream.send('initialize', {
          protocolVersion:
            typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'figcraft-hub-gateway', version: '0.1.0' },
        });
        session.upstream.notify('notifications/initialized', {});
        session.initialized = true;

        const upstreamResult = (upstreamInit.result || {}) as Record<string, unknown>;
        return {
          sessionId: session.id,
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof upstreamResult.protocolVersion === 'string'
                  ? upstreamResult.protocolVersion
                  : '2025-03-26',
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: 'figcraft-hub-mcp',
                version: '0.1.0',
              },
              instructions:
                typeof upstreamResult.instructions === 'string'
                  ? `FigCraft Hub Remote MCP. Use hub_list_teams, hub_list_projects, hub_list_files (com search/sort), hub_open_file, hub_share_file e hub_publish_file para navegar e gerenciar arquivos do Hub. Após abrir um arquivo com hub_open_file, use inspect_document, get_node, screenshot e run_command — incluindo version.list/file.saveVersion (histórico), branch.list/branch.create (branches), variable.list/variable.export/variable.import (variáveis/tokens), style.list (estilos locais), component.list/component.properties (componentes), comment.list/comment.add (comentários), proto.link/proto.flow.add (protótipo) e collab.peers (presença ao vivo).\n\n${upstreamResult.instructions}`
                  : 'FigCraft Hub Remote MCP. Use hub_list_teams, hub_list_projects, hub_list_files (com search/sort), hub_open_file, hub_share_file e hub_publish_file. Comandos de versões, branches, variáveis, estilos, componentes, comentários, protótipo e presença estão disponíveis via run_command.',
            },
          },
        };
      } catch (err) {
        await sessionManager.destroySession(session.id, 'init_failed');
        return {
          response: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Erro ao inicializar sessão headless do FigCraft',
            },
          },
        };
      }
    }

    if (!sessionIdHeader) {
      return {
        status: 400,
        response: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32600,
            message: 'Header Mcp-Session-Id obrigatório após initialize',
          },
        },
      };
    }

    const session = sessionManager.getSession(sessionIdHeader, auth.user.id);
    if (!session) {
      return {
        status: 404,
        response: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32004,
            message: 'Sessão MCP não encontrada ou expirada. Execute initialize novamente.',
          },
        },
      };
    }

    if (isNotification) {
      if (msg.method !== 'notifications/initialized') {
        session.upstream.notify(msg.method, msg.params);
      }
      return { response: null, status: 202 };
    }

    if (msg.method === 'ping') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: {},
        },
      };
    }

    if (msg.method === 'tools/list') {
      try {
        const upstreamRes = await session.upstream.send('tools/list', msg.params);
        const upstreamTools = Array.isArray((upstreamRes.result as { tools?: unknown[] } | undefined)?.tools)
          ? ((upstreamRes.result as { tools: Array<{ name: string; [k: string]: unknown }> }).tools)
          : [];

        const combined = [...HUB_TOOL_DEFINITIONS, ...upstreamTools].filter((tool) =>
          isToolVisibleForScopes(tool.name, auth.scopes)
        );

        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: { tools: combined },
          },
        };
      } catch (err) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Erro ao listar ferramentas MCP',
            },
          },
        };
      }
    }

    if (msg.method === 'tools/call') {
      const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const toolArgs =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};

      const policy = assertToolCallAllowed(toolName, toolArgs, auth.scopes);
      if (!policy.allowed) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: policy.reason }],
            },
          },
        };
      }

      try {
        if (isHubTool(toolName)) {
          const result = await executeHubTool({
            name: toolName,
            args: toolArgs,
            user: auth.user,
            scopes: auth.scopes,
            db: deps.db,
            config: deps.config,
            bridge: deps.bridge,
            session,
          });
          return {
            response: {
              jsonrpc: '2.0',
              id,
              result,
            },
          };
        }

        const upstreamRes = await session.upstream.send('tools/call', msg.params);
        const errInfo = extractResponseErrorInfo(upstreamRes);
        if (
          !errInfo.isError &&
          session.activeFileId &&
          session.activeFileAccess === 'edit' &&
          !assertToolCallAllowed(toolName, toolArgs, ['designs:read']).allowed
        ) {
          deps.db
            .prepare('UPDATE files SET updated_at = ?, updated_by = ? WHERE id = ?')
            .run(new Date().toISOString(), auth.user.id, session.activeFileId);
        }
        return {
          response: {
            jsonrpc: '2.0',
            id,
            ...(upstreamRes.error ? { error: upstreamRes.error } : { result: upstreamRes.result }),
          },
        };
      } catch (err) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Erro ao executar ferramenta MCP',
            },
          },
        };
      }
    }

    // Forward standard MCP methods (resources/*, prompts/*, logging/*, etc.)
    try {
      const upstreamRes = await session.upstream.send(msg.method, msg.params);
      return {
        response: {
          jsonrpc: '2.0',
          id,
          ...(upstreamRes.error ? { error: upstreamRes.error } : { result: upstreamRes.result }),
        },
      };
    } catch (err) {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : `Erro ao encaminhar método ${msg.method}`,
          },
        },
      };
    }
  }

  router.post('/', async (c) => {
    const startedAt = Date.now();
    const db = c.get('db');
    const token = extractBearerHeader(c.req.header('authorization'));
    const auth = token ? authenticateBearerToken(db, token) : null;
    if (!auth) {
      recordMcpAuditLog(db, {
        httpMethod: 'POST',
        httpStatus: 401,
        rpcErrorCode: -32001,
        isError: true,
        errorMessage: 'Autenticação Bearer obrigatória (PAT ou OAuth 2.1)',
        durationMs: Date.now() - startedAt,
      });
      return unauthorizedResponse(c);
    }

    const payload = await c.req.json().catch(() => null);
    if (!payload || typeof payload !== 'object') {
      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        httpMethod: 'POST',
        httpStatus: 400,
        rpcErrorCode: -32700,
        isError: true,
        errorMessage: 'JSON-RPC inválido',
        durationMs: Date.now() - startedAt,
      });
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON-RPC inválido' } },
        400
      );
    }

    const sessionIdHeader = c.req.header('mcp-session-id');
    const deps = { db, config: c.get('config'), bridge: c.get('bridge') };

    const logItem = (
      item: JsonRpcRequest,
      out: { response: JsonRpcResponse | null; sessionId?: string; status?: number },
      itemStartedAt: number
    ) => {
      const toolName =
        item.method === 'tools/call' && typeof item.params?.name === 'string' ? item.params.name : null;
      const toolArgs =
        item.method === 'tools/call' && item.params?.arguments && typeof item.params.arguments === 'object'
          ? (item.params.arguments as Record<string, unknown>)
          : null;
      const commandId =
        toolName === 'run_command' && typeof toolArgs?.command === 'string' ? toolArgs.command : null;
      const errInfo = extractResponseErrorInfo(out.response);
      const httpStatus = out.status || (out.response === null ? 202 : 200);
      const responseBytes = out.response ? Buffer.byteLength(JSON.stringify(out.response), 'utf8') : 0;

      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        sessionId: out.sessionId || sessionIdHeader || null,
        httpMethod: 'POST',
        rpcMethod: item.method,
        toolName,
        commandId,
        httpStatus,
        rpcErrorCode: errInfo.rpcErrorCode,
        isError: errInfo.isError || httpStatus >= 400,
        errorMessage: errInfo.errorMessage,
        durationMs: Date.now() - itemStartedAt,
        responseBytes,
      });
    };

    if (Array.isArray(payload)) {
      const responses: JsonRpcResponse[] = [];
      let assignedSessionId: string | undefined;
      for (const item of payload as JsonRpcRequest[]) {
        const itemStartedAt = Date.now();
        const out = await handleJsonRpcMessage(item, auth, assignedSessionId || sessionIdHeader, deps);
        if (out.sessionId) assignedSessionId = out.sessionId;
        logItem(item, out, itemStartedAt);
        if (out.response) responses.push(out.response);
      }
      if (assignedSessionId) c.header('Mcp-Session-Id', assignedSessionId);
      if (responses.length === 0) return c.body(null, 202);
      return c.json(responses, 200);
    }

    const singleItem = payload as JsonRpcRequest;
    const out = await handleJsonRpcMessage(singleItem, auth, sessionIdHeader, deps);
    logItem(singleItem, out, startedAt);
    if (out.sessionId) c.header('Mcp-Session-Id', out.sessionId);
    if (out.response === null) return c.body(null, out.status || 202);
    return c.json(out.response, out.status || 200);
  });

  // Streamable HTTP SSE channel for server-initiated notifications / keep-alive
  router.get('/', (c) => {
    const startedAt = Date.now();
    const db = c.get('db');
    const token = extractBearerHeader(c.req.header('authorization'));
    const auth = token ? authenticateBearerToken(db, token) : null;
    if (!auth) {
      recordMcpAuditLog(db, {
        httpMethod: 'GET',
        rpcMethod: 'sse/connect',
        httpStatus: 401,
        rpcErrorCode: -32001,
        isError: true,
        errorMessage: 'Autenticação Bearer obrigatória (PAT ou OAuth 2.1)',
        durationMs: Date.now() - startedAt,
      });
      return unauthorizedResponse(c);
    }

    const sessionId = c.req.header('mcp-session-id');
    if (!sessionId) {
      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        httpMethod: 'GET',
        rpcMethod: 'sse/connect',
        httpStatus: 400,
        isError: true,
        errorMessage: 'Header Mcp-Session-Id obrigatório',
        durationMs: Date.now() - startedAt,
      });
      return c.json({ error: 'Header Mcp-Session-Id obrigatório' }, 400);
    }
    const session = sessionManager.getSession(sessionId, auth.user.id);
    if (!session) {
      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        sessionId,
        httpMethod: 'GET',
        rpcMethod: 'sse/connect',
        httpStatus: 404,
        isError: true,
        errorMessage: 'Sessão MCP não encontrada ou expirada',
        durationMs: Date.now() - startedAt,
      });
      return c.json({ error: 'Sessão MCP não encontrada ou expirada' }, 404);
    }

    recordMcpAuditLog(db, {
      userId: auth.user.id,
      userEmail: auth.user.email,
      tokenType: auth.tokenType,
      clientId: auth.clientId || null,
      sessionId: session.id,
      httpMethod: 'GET',
      rpcMethod: 'sse/connect',
      httpStatus: 200,
      isError: false,
      durationMs: Date.now() - startedAt,
    });

    const encoder = new TextEncoder();
    let keepAlive: NodeJS.Timeout | null = null;
    let closed = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const closeStream = () => {
      if (closed) return;
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      session.sseClosers.delete(closeStream);
      if (streamController) {
        try {
          streamController.close();
        } catch {
          // stream already closed by client
        }
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        session.sseClosers.add(closeStream);
        controller.enqueue(encoder.encode(': connected\n\n'));
        keepAlive = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
          } catch {
            closeStream();
          }
        }, 25_000);
        keepAlive.unref();
      },
      cancel() {
        closeStream();
      },
    });

    c.header('Content-Type', 'text/event-stream; charset=utf-8');
    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('Connection', 'keep-alive');
    c.header('Mcp-Session-Id', session.id);
    return c.body(stream, 200);
  });

  router.delete('/', async (c) => {
    const startedAt = Date.now();
    const db = c.get('db');
    const token = extractBearerHeader(c.req.header('authorization'));
    const auth = token ? authenticateBearerToken(db, token) : null;
    if (!auth) {
      recordMcpAuditLog(db, {
        httpMethod: 'DELETE',
        rpcMethod: 'session/delete',
        httpStatus: 401,
        rpcErrorCode: -32001,
        isError: true,
        errorMessage: 'Autenticação Bearer obrigatória (PAT ou OAuth 2.1)',
        durationMs: Date.now() - startedAt,
      });
      return unauthorizedResponse(c);
    }

    const sessionId = c.req.header('mcp-session-id');
    if (!sessionId) {
      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        httpMethod: 'DELETE',
        rpcMethod: 'session/delete',
        httpStatus: 400,
        isError: true,
        errorMessage: 'Header Mcp-Session-Id obrigatório',
        durationMs: Date.now() - startedAt,
      });
      return c.json({ error: 'Header Mcp-Session-Id obrigatório' }, 400);
    }
    const session = sessionManager.getSession(sessionId, auth.user.id);
    if (!session) {
      recordMcpAuditLog(db, {
        userId: auth.user.id,
        userEmail: auth.user.email,
        tokenType: auth.tokenType,
        clientId: auth.clientId || null,
        sessionId,
        httpMethod: 'DELETE',
        rpcMethod: 'session/delete',
        httpStatus: 404,
        isError: true,
        errorMessage: 'Sessão MCP não encontrada',
        durationMs: Date.now() - startedAt,
      });
      return c.json({ error: 'Sessão MCP não encontrada' }, 404);
    }

    await sessionManager.destroySession(sessionId, 'client_delete');
    recordMcpAuditLog(db, {
      userId: auth.user.id,
      userEmail: auth.user.email,
      tokenType: auth.tokenType,
      clientId: auth.clientId || null,
      sessionId,
      httpMethod: 'DELETE',
      rpcMethod: 'session/delete',
      httpStatus: 204,
      isError: false,
      durationMs: Date.now() - startedAt,
    });
    return c.body(null, 204);
  });

  return router;
}
