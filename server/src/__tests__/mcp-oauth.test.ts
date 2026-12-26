import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import test from 'node:test';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { buildBlankFigcraftArchive } from '../figcraft/blank.js';
import { MemoryFigcraftBridge } from '../figcraft/bridge.js';
import { McpSessionManager, type JsonRpcResponse, type McpUpstreamTransport } from '../mcp/session-manager.js';

function createFakeUpstream(sandboxDir: string): McpUpstreamTransport & { calls: Array<{ method: string; params?: unknown }> } {
  const calls: Array<{ method: string; params?: unknown }> = [];
  return {
    calls,
    async send(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
      calls.push({ method, params });
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id: 1,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'figcraft-fake', version: '0.21.0' },
            instructions: 'Fake FigCraft headless',
          },
        };
      }
      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id: 2,
          result: {
            tools: [
              { name: 'inspect_document', description: 'Inspect', inputSchema: { type: 'object' } },
              { name: 'create_node', description: 'Create node', inputSchema: { type: 'object' } },
              { name: 'run_command', description: 'Run command', inputSchema: { type: 'object' } },
            ],
          },
        };
      }
      if (method === 'tools/call') {
        const name = params?.name;
        const args = (params?.arguments || {}) as Record<string, unknown>;
        if (name === 'run_command' && args.command === 'collab.join') {
          const link = (args.params as { link?: string } | undefined)?.link;
          if (!link || !link.startsWith('figcraft://join?')) {
            return {
              jsonrpc: '2.0',
              id: 3,
              result: { isError: true, content: [{ type: 'text', text: 'missing link param' }] },
            };
          }
          return { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'joined' }] } };
        }
        if (name === 'save_file') {
          const outPath = typeof args.path === 'string' ? args.path : undefined;
          if (outPath && outPath.startsWith(sandboxDir)) {
            await fs.writeFile(outPath, buildBlankFigcraftArchive('Published via MCP'));
          }
          return { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'saved' }] } };
        }
        return {
          jsonrpc: '2.0',
          id: 3,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }] },
        };
      }
      return { jsonrpc: '2.0', id: 4, result: {} };
    },
    notify() {
      // no-op
    },
    async close() {
      // no-op
    },
  };
}

function createMcpTestContext() {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://design.test.local',
    INVITE_ONLY: 'false',
  });
  const bridge = new MemoryFigcraftBridge(config.wsPublicUrl);
  const sessionManager = new McpSessionManager({
    cliBin: '/bin/false',
    wsPublicUrl: config.wsPublicUrl,
    sessionTtlMinutes: 15,
    maxSessions: 5,
    upstreamFactory: ({ sandboxDir }) => createFakeUpstream(sandboxDir),
  });
  const app = createApp({ db, config, bridge, mcpSessionManager: sessionManager });
  return { db, config, bridge, sessionManager, app };
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0] || '';
}

async function registerUser(app: ReturnType<typeof createApp>, name: string, email: string) {
  const res = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password: 'Password123!' }),
  });
  assert.equal(res.status, 201);
  return {
    cookie: extractCookie(res),
    user: ((await res.json()) as { user: { id: string; email: string } }).user,
  };
}

test('Remote MCP requires Bearer auth with WWW-Authenticate discovery header', async () => {
  const { app, sessionManager } = createMcpTestContext();
  try {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(res.status, 401);
    const wwwAuth = res.headers.get('www-authenticate') || '';
    assert.ok(wwwAuth.includes('resource_metadata="https://design.test.local/.well-known/oauth-protected-resource"'));
  } finally {
    await sessionManager.shutdown();
  }
});

test('PAT lifecycle, Remote MCP Streamable HTTP, scope enforcement and session isolation', async () => {
  const { app, bridge, sessionManager } = createMcpTestContext();
  try {
    const owner = await registerUser(app, 'Gabriel', 'owner@example.com');
    const other = await registerUser(app, 'Outro', 'other@example.com');

    // Find starter team & project, create one file
    const teamsRes = await app.request('/api/teams', { headers: { Cookie: owner.cookie } });
    const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
    const teamId = teams[0].id;
    const projRes = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: owner.cookie } });
    const { projects } = (await projRes.json()) as { projects: Array<{ id: string }> };
    const projectId = projects[0].id;

    const fileRes = await app.request(`/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Home Prototype' }),
    });
    const { file } = (await fileRes.json()) as { file: { id: string } };

    // 1. Create read-only PAT
    const roPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Claude ReadOnly', scopes: ['designs:read'], expiresInDays: 30 }),
    });
    assert.equal(roPatRes.status, 201);
    const roPat = (await roPatRes.json()) as { token: string; record: { id: string; scopes: string[] } };
    assert.ok(roPat.token.startsWith('fc_pat_'));
    assert.deepEqual(roPat.record.scopes, ['designs:read']);

    // 2. Initialize MCP session with read-only PAT
    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    // 3. tools/list hides write tools for designs:read token
    const listRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listBody.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('hub_list_files'));
    assert.ok(toolNames.includes('hub_open_file'));
    assert.ok(toolNames.includes('inspect_document'));
    assert.ok(!toolNames.includes('hub_publish_file'));
    assert.ok(!toolNames.includes('create_node'));

    // 4. hub_list_files works and returns editorUrl
    const filesCall = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hub_list_files', arguments: {} },
      }),
    });
    const filesCallBody = (await filesCall.json()) as { result: { content: Array<{ text: string }> } };
    const parsedFiles = JSON.parse(filesCallBody.result.content[0].text) as { files: Array<{ id: string; editorUrl: string }> };
    assert.equal(parsedFiles.files.length, 1);
    assert.equal(parsedFiles.files[0].id, file.id);

    // 5. Read-only token blocks create_node and hub_open_file(edit)
    const blockedWrite = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'create_node', arguments: { type: 'frame' } },
      }),
    });
    const blockedWriteBody = (await blockedWrite.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(blockedWriteBody.result.isError, true);

    const blockedEditOpen = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hub_open_file', arguments: { fileId: file.id, access: 'edit' } },
      }),
    });
    const blockedEditBody = (await blockedEditOpen.json()) as { result: { isError: boolean } };
    assert.equal(blockedEditBody.result.isError, true);

    // 5b. Read-only token blocks run_command bypass attempting { id: 'comment.list', command: 'node.create' }
    const bypassAttempt = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: { name: 'run_command', arguments: { id: 'comment.list', command: 'node.create', params: {} } },
      }),
    });
    const bypassBody = (await bypassAttempt.json()) as { result: { isError: boolean } };
    assert.equal(bypassBody.result.isError, true);

    // 5c. Non-expiring PAT (expiresInDays: null) persists expiresAt: null
    const neverPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Permanent PAT', scopes: ['designs:read'], expiresInDays: null }),
    });
    assert.equal(neverPatRes.status, 201);
    const neverPat = (await neverPatRes.json()) as { record: { expiresAt: string | null } };
    assert.equal(neverPat.record.expiresAt, null);

    // 5d. GET /mcp SSE preserves CORS headers
    const sseRes = await app.request('/mcp', {
      method: 'GET',
      headers: {
        Origin: 'https://claude.ai',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${roPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get('access-control-allow-origin'), 'https://claude.ai');
    await sseRes.body?.cancel();

    // 6. Session isolation: another user cannot hijack sessionId
    const otherPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: other.cookie },
      body: JSON.stringify({ name: 'Other PAT', scopes: ['designs:read'] }),
    });
    const otherPat = (await otherPatRes.json()) as { token: string };
    const hijackRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${otherPat.token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    assert.equal(hijackRes.status, 404);

    // 7. Create read-write PAT and test hub_open_file(edit) + hub_publish_file
    const rwPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Claude Full', scopes: ['designs:write'] }),
    });
    const rwPat = (await rwPatRes.json()) as { token: string };
    const rwInit = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rwPat.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const rwSessionId = rwInit.headers.get('mcp-session-id')!;

    const openEdit = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rwPat.token}`,
        'Mcp-Session-Id': rwSessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hub_open_file', arguments: { fileId: file.id, access: 'edit' } },
      }),
    });
    const openEditBody = (await openEdit.json()) as { result: { content: Array<{ text: string }> } };
    const openParsed = JSON.parse(openEditBody.result.content[0].text) as { opened: boolean; access: string };
    assert.equal(openParsed.opened, true);
    assert.equal(openParsed.access, 'edit');

    const publishRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rwPat.token}`,
        'Mcp-Session-Id': rwSessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hub_publish_file', arguments: { projectId, name: 'Published From MCP' } },
      }),
    });
    const publishBody = (await publishRes.json()) as { result: { content: Array<{ text: string }> } };
    const publishParsed = JSON.parse(publishBody.result.content[0].text) as { published: boolean; file: { name: string } };
    assert.equal(publishParsed.published, true);
    assert.equal(publishParsed.file.name, 'Published From MCP');
    assert.equal(bridge.files.size, 2);

    // 8. DELETE /mcp destroys session
    const delSession = await app.request('/mcp', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${roPat.token}`, 'Mcp-Session-Id': sessionId },
    });
    assert.equal(delSession.status, 204);

    // 9. Revoking PAT blocks future requests immediately
    const revRes = await app.request(`/api/tokens/${roPat.record.id}`, {
      method: 'DELETE',
      headers: { Cookie: owner.cookie },
    });
    assert.equal(revRes.status, 200);

    const afterRevoke = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await sessionManager.shutdown();
  }
});

test('OAuth 2.1 full flow: discovery, DCR, PKCE S256, token exchange, refresh rotation and revocation', async () => {
  const { app, db, sessionManager } = createMcpTestContext();
  try {
    const owner = await registerUser(app, 'Gabriel', 'oauth@example.com');

    // 1. Discovery endpoints
    const prmRes = await app.request('/.well-known/oauth-protected-resource');
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    assert.equal(prm.resource, 'https://design.test.local/mcp');
    assert.deepEqual(prm.authorization_servers, ['https://design.test.local']);

    const asRes = await app.request('/.well-known/oauth-authorization-server');
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as { code_challenge_methods_supported: string[]; registration_endpoint: string };
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
    assert.equal(asMeta.registration_endpoint, 'https://design.test.local/oauth/register');

    // 2. DCR rejects insecure non-localhost HTTP redirect_uri
    const badDcr = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://evil.example.com/cb'] }),
    });
    assert.equal(badDcr.status, 400);

    // 3. DCR succeeds for HTTPS callback (e.g., Claude.ai)
    const dcrRes = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Web',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcrRes.status, 201);
    const client = (await dcrRes.json()) as { client_id: string };
    assert.ok(client.client_id.startsWith('fc_client_'));

    // 4. Generate PKCE S256 pair
    const codeVerifier = crypto.randomBytes(48).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    // /oauth/authorize redirects to /oauth/consent
    const authzRes = await app.request(
      `/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(
        'https://claude.ai/api/mcp/auth_callback'
      )}&response_type=code&scope=designs:read%20designs:write&state=xyz123&code_challenge=${encodeURIComponent(
        codeChallenge
      )}&code_challenge_method=S256`
    );
    assert.equal(authzRes.status, 302);
    assert.ok((authzRes.headers.get('location') || '').startsWith('/oauth/consent?'));

    // 5. User approves with partial scope (designs:read only)
    const decisionRes = await app.request('/api/oauth/authorize/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({
        client_id: client.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        state: 'xyz123',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        approve: true,
        scopes: ['designs:read'],
      }),
    });
    assert.equal(decisionRes.status, 200);
    const { redirectTo } = (await decisionRes.json()) as { redirectTo: string };
    const cbUrl = new URL(redirectTo);
    assert.equal(cbUrl.searchParams.get('state'), 'xyz123');
    const code = cbUrl.searchParams.get('code')!;
    assert.ok(code.startsWith('fc_code_'));

    // 6. Exchange with wrong PKCE verifier fails
    const badExchange = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: 'wrong-verifier-with-enough-length-0123456789abcdef',
      }).toString(),
    });
    assert.equal(badExchange.status, 400);

    // 7. Exchange with correct PKCE verifier succeeds
    const tokenRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
    assert.ok(tokens.access_token.startsWith('fc_at_'));
    assert.ok(tokens.refresh_token.startsWith('fc_rt_'));
    assert.equal(tokens.scope, 'designs:read');

    // 8. Access token works on /mcp
    const mcpInit = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(mcpInit.status, 200);

    // 8b. Replaying an already-consumed authorization code fails and revokes the issued token family
    const replayCodeRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(replayCodeRes.status, 400);

    const revokedAfterCodeReplay = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    assert.equal(revokedAfterCodeReplay.status, 401);

    // Issue a fresh authorization code to test refresh rotation + reuse detection
    const decision2Res = await app.request('/api/oauth/authorize/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({
        client_id: client.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        approve: true,
        scopes: ['designs:read'],
      }),
    });
    const code2 = new URL(((await decision2Res.json()) as { redirectTo: string }).redirectTo).searchParams.get('code')!;
    const token2Res = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: code2,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: codeVerifier,
      }).toString(),
    });
    const tokens2 = (await token2Res.json()) as { access_token: string; refresh_token: string };

    // 9. Refresh token rotation works and detects reuse after grace window
    const refresh1 = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens2.refresh_token,
      }).toString(),
    });
    assert.equal(refresh1.status, 200);
    const rotated = (await refresh1.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(rotated.refresh_token, tokens2.refresh_token);

    // Simulate elapsed time beyond grace window and replay old refresh token -> revokes whole family
    db.prepare('UPDATE oauth_refresh_tokens SET rotated_at = ? WHERE rotated_at IS NOT NULL').run(
      new Date(Date.now() - 60_000).toISOString()
    );
    const replay = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: tokens2.refresh_token,
      }).toString(),
    });
    assert.equal(replay.status, 400);

    // Rotated access token must now be revoked too
    const afterFamilyRevoke = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rotated.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    assert.equal(afterFamilyRevoke.status, 401);
  } finally {
    await sessionManager.shutdown();
  }
});

test('LRU session eviction prevents HTTP 503 for stateless clients and OAuth clients API enforces RBAC', async () => {
  const { app, sessionManager } = createMcpTestContext();
  try {
    const admin = await registerUser(app, 'Admin', 'admin-lru@example.com');
    const member = await registerUser(app, 'Member', 'member-lru@example.com');

    // 1. Stateless client calling initialize 12 times without DELETE /mcp (maxSessions = 5) must never get 503
    const patRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ name: 'Stateless Agent', scopes: ['designs:read'] }),
    });
    const pat = (await patRes.json()) as { token: string };

    const sessionIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'initialize', params: {} }),
      });
      assert.equal(res.status, 200, `initialize #${i + 1} should not fail with 503`);
      const sid = res.headers.get('mcp-session-id');
      assert.ok(sid);
      sessionIds.push(sid);
    }

    // Oldest session was evicted (404), newest session is active (200)
    const oldestPing = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pat.token}`,
        'Mcp-Session-Id': sessionIds[0],
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }),
    });
    assert.equal(oldestPing.status, 404);

    const newestPing = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pat.token}`,
        'Mcp-Session-Id': sessionIds[sessionIds.length - 1],
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping' }),
    });
    assert.equal(newestPing.status, 200);

    // 2. OAuth clients UI API: create, list, non-admin delete blocked (403), superadmin delete succeeds (200)
    const createClientRes = await app.request('/api/oauth/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        clientName: 'Meta Muse',
        redirectUris: ['https://agent.meta.ai/api/hatch/oauth/callback'],
        scopes: ['designs:read', 'designs:write'],
      }),
    });
    assert.equal(createClientRes.status, 201);
    const createdClient = (await createClientRes.json()) as { client: { clientId: string; clientName: string } };
    assert.ok(createdClient.client.clientId.startsWith('fc_client_'));

    const listClientsRes = await app.request('/api/oauth/clients', { headers: { Cookie: admin.cookie } });
    assert.equal(listClientsRes.status, 200);
    const listed = (await listClientsRes.json()) as { clients: Array<{ clientId: string }> };
    assert.ok(listed.clients.some((c) => c.clientId === createdClient.client.clientId));

    const forbiddenDelete = await app.request(`/api/oauth/clients/${encodeURIComponent(createdClient.client.clientId)}`, {
      method: 'DELETE',
      headers: { Cookie: member.cookie },
    });
    assert.equal(forbiddenDelete.status, 403);

    const allowedDelete = await app.request(`/api/oauth/clients/${encodeURIComponent(createdClient.client.clientId)}`, {
      method: 'DELETE',
      headers: { Cookie: admin.cookie },
    });
    assert.equal(allowedDelete.status, 200);
  } finally {
    await sessionManager.shutdown();
  }
});

test('Web-MCP parity: expanded read-only commands, search/sort, hub_share_file and project_members RBAC', async () => {
  const { app, db, sessionManager } = createMcpTestContext();
  try {
    const owner = await registerUser(app, 'Owner', 'parity-owner@example.com');
    const guest = await registerUser(app, 'Guest Commenter', 'parity-guest@example.com');

    // Starter team & project + a second isolated project
    const teamsRes = await app.request('/api/teams', { headers: { Cookie: owner.cookie } });
    const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
    const teamId = teams[0].id;

    const projRes = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: owner.cookie } });
    const { projects } = (await projRes.json()) as { projects: Array<{ id: string }> };
    const publicProjId = projects[0].id;

    const secretProjRes = await app.request(`/api/teams/${teamId}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Secret Project' }),
    });
    const { project: secretProj } = (await secretProjRes.json()) as { project: { id: string } };

    // Create 2 files in publicProj and 1 in secretProj
    const f1Res = await app.request(`/api/projects/${publicProjId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Beta Paleta Azul' }),
    });
    const { file: f1 } = (await f1Res.json()) as { file: { id: string } };

    await app.request(`/api/projects/${publicProjId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Alpha Home' }),
    });

    await app.request(`/api/projects/${secretProj.id}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Confidential Draft' }),
    });

    // Grant guest commenter access ONLY to publicProj via project_members
    db.prepare(
      'INSERT INTO project_members (project_id, user_id, role, added_by, joined_at) VALUES (?, ?, ?, ?, ?)'
    ).run(publicProjId, guest.user.id, 'commenter', owner.user.id, new Date().toISOString());

    // 1. Read-only PAT for owner can call expanded read-only commands & hub_share_file(view)
    const roPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'ReadOnly Parity', scopes: ['designs:read'] }),
    });
    const roPat = ((await roPatRes.json()) as { token: string }).token;
    const roInit = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const roSid = roInit.headers.get('mcp-session-id')!;

    for (const cmd of ['version.list', 'version.exitPreview', 'branch.list', 'variable.list', 'variable.export', 'style.list', 'component.list', 'collab.peers']) {
      const cmdRes = await app.request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'run_command', arguments: { command: cmd, params: {} } },
        }),
      });
      const cmdBody = (await cmdRes.json()) as { result: { isError?: boolean } };
      assert.notEqual(cmdBody.result.isError, true, `${cmd} should be allowed in designs:read`);
    }

    // Mutating commands remain blocked in designs:read
    for (const cmd of ['branch.create', 'variable.set', 'proto.settings']) {
      const cmdRes = await app.request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'run_command', arguments: { command: cmd, params: {} } },
        }),
      });
      const cmdBody = (await cmdRes.json()) as { result: { isError?: boolean } };
      assert.equal(cmdBody.result.isError, true, `${cmd} must remain blocked in designs:read`);
    }

    // 2. hub_list_files search & sort
    const searchRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'hub_list_files', arguments: { projectId: publicProjId, sort: 'name-asc' } },
      }),
    });
    const searchBody = (await searchRes.json()) as { result: { content: Array<{ text: string }> } };
    const sortedFiles = (JSON.parse(searchBody.result.content[0].text) as { files: Array<{ name: string }> }).files;
    assert.deepEqual(
      sortedFiles.map((f) => f.name),
      ['Alpha Home', 'Beta Paleta Azul']
    );

    const filteredRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'hub_list_files', arguments: { search: 'paleta' } },
      }),
    });
    const filteredFiles = (
      JSON.parse(((await filteredRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
        files: Array<{ name: string }>;
      }
    ).files;
    assert.equal(filteredFiles.length, 1);
    assert.equal(filteredFiles[0].name, 'Beta Paleta Azul');

    // 3. hub_share_file: view works in designs:read, edit is blocked
    const shareViewRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'hub_share_file', arguments: { fileId: f1.id, access: 'view', expiresInHours: 24 } },
      }),
    });
    const shareViewData = JSON.parse(
      ((await shareViewRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text
    ) as { access: string; expiresInHours: number; shareUrl: string };
    assert.equal(shareViewData.access, 'view');
    assert.equal(shareViewData.expiresInHours, 24);
    assert.ok(shareViewData.shareUrl.includes('/figcraft/#join='));

    for (const forbiddenAccess of ['comment', 'edit']) {
      const shareBlocked = await app.request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roPat}`, 'Mcp-Session-Id': roSid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: { name: 'hub_share_file', arguments: { fileId: f1.id, access: forbiddenAccess, expiresInHours: 24 } },
        }),
      });
      assert.equal(((await shareBlocked.json()) as { result: { isError?: boolean } }).result.isError, true);
    }

    // 4. Guest commenter (project_members only) with designs:write token sees ONLY publicProj, can open/share comment, blocked on edit/publish
    const guestPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guest.cookie },
      body: JSON.stringify({ name: 'Guest Full Token', scopes: ['designs:write'] }),
    });
    const guestPat = ((await guestPatRes.json()) as { token: string }).token;
    const guestInit = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const guestSid = guestInit.headers.get('mcp-session-id')!;

    const guestTeamsRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hub_list_teams', arguments: {} } }),
    });
    const guestTeams = (
      JSON.parse(((await guestTeamsRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
        teams: Array<{ id: string; projectOnly: boolean; role: string }>;
      }
    ).teams;
    const sharedTeam = guestTeams.find((t) => t.id === teamId);
    assert.ok(sharedTeam);
    assert.equal(sharedTeam.projectOnly, true);
    assert.equal(sharedTeam.role, 'commenter');

    const guestProjectsRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 25,
        method: 'tools/call',
        params: { name: 'hub_list_projects', arguments: { teamId } },
      }),
    });
    const guestProjects = (
      JSON.parse(((await guestProjectsRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
        projects: Array<{ id: string; name: string }>;
      }
    ).projects;
    assert.equal(guestProjects.length, 1);
    assert.equal(guestProjects[0].id, publicProjId);

    const guestFilesRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hub_list_files', arguments: { teamId } },
      }),
    });
    const guestFiles = (
      JSON.parse(((await guestFilesRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
        files: Array<{ name: string }>;
      }
    ).files;
    assert.equal(guestFiles.length, 2);
    assert.ok(!guestFiles.some((f) => f.name === 'Confidential Draft'));

    const guestOpenComment = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hub_open_file', arguments: { fileId: f1.id, access: 'comment' } },
      }),
    });
    const openCommentParsed = JSON.parse(
      ((await guestOpenComment.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text
    ) as { opened: boolean; access: string; role: string };
    assert.equal(openCommentParsed.opened, true);
    assert.equal(openCommentParsed.access, 'comment');
    assert.equal(openCommentParsed.role, 'commenter');

    const guestOpenEdit = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hub_open_file', arguments: { fileId: f1.id, access: 'edit' } },
      }),
    });
    assert.equal(((await guestOpenEdit.json()) as { result: { isError?: boolean } }).result.isError, true);

    const guestPublish = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestPat}`, 'Mcp-Session-Id': guestSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'hub_publish_file', arguments: { projectId: publicProjId, name: 'Unauthorized' } },
      }),
    });
    assert.equal(((await guestPublish.json()) as { result: { isError?: boolean } }).result.isError, true);
  } finally {
    await sessionManager.shutdown();
  }
});

test('automatic link recycling revokes prior session/mcp links while keeping active share links intact', async () => {
  const { app, bridge, sessionManager } = createMcpTestContext();
  try {
    const owner = await registerUser(app, 'Owner', 'recycle-owner@example.com');
    const teamsRes = await app.request('/api/teams', { headers: { Cookie: owner.cookie } });
    const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
    const projRes = await app.request(`/api/teams/${teams[0].id}/projects`, { headers: { Cookie: owner.cookie } });
    const { projects } = (await projRes.json()) as { projects: Array<{ id: string }> };
    const fileRes = await app.request(`/api/projects/${projects[0].id}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Recycle Target' }),
    });
    const { file } = (await fileRes.json()) as { file: { id: string } };

    // 1. Create a share link -> must survive repeated session & MCP openings
    const shareRes = await app.request(`/api/files/${file.id}/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ access: 'view', expiresInHours: 24 }),
    });
    assert.equal(shareRes.status, 200);
    const activeAfterShare = [...bridge.links.values()].filter((l) => !l.revoked);
    assert.equal(activeAfterShare.length, 1);

    // 2. Open web session 4 times -> only 1 web session link + 1 share link remain active
    for (let i = 0; i < 4; i++) {
      const sRes = await app.request(`/api/files/${file.id}/session`, {
        method: 'POST',
        headers: { Cookie: owner.cookie },
      });
      assert.equal(sRes.status, 200);
    }
    const activeAfterWeb = [...bridge.links.values()].filter((l) => !l.revoked);
    assert.equal(activeAfterWeb.length, 2);

    // 3. Open via MCP 5 times -> only 1 mcp link + 1 web link + 1 share link remain active
    const patRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ name: 'Recycle MCP', scopes: ['designs:write'] }),
    });
    const pat = ((await patRes.json()) as { token: string }).token;
    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;

    for (let i = 0; i < 5; i++) {
      const openRes = await app.request('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: i + 10,
          method: 'tools/call',
          params: { name: 'hub_open_file', arguments: { fileId: file.id, access: 'edit' } },
        }),
      });
      assert.equal(openRes.status, 200);
    }
    const activeAfterMcp = [...bridge.links.values()].filter((l) => !l.revoked);
    assert.equal(activeAfterMcp.length, 3);

    // 4. DELETE /mcp revokes the MCP session's link automatically -> back to 2 (1 web + 1 share)
    const delRes = await app.request('/mcp', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${pat}`, 'Mcp-Session-Id': sid },
    });
    assert.equal(delRes.status, 204);
    const activeAfterDelete = [...bridge.links.values()].filter((l) => !l.revoked);
    assert.equal(activeAfterDelete.length, 2);
  } finally {
    await sessionManager.shutdown();
  }
});

test('MCP audit logs persist requests/errors/lifecycle, enforce RBAC on /api/mcp/logs and sync files.updated_at', async () => {
  const { app, db, sessionManager } = createMcpTestContext();
  try {
    const admin = await registerUser(app, 'Admin Logs', 'logs-admin@example.com');
    const member = await registerUser(app, 'Member Logs', 'logs-member@example.com');

    // Create a file with an old updated_at timestamp
    const teamsRes = await app.request('/api/teams', { headers: { Cookie: admin.cookie } });
    const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
    const projRes = await app.request(`/api/teams/${teams[0].id}/projects`, { headers: { Cookie: admin.cookie } });
    const { projects } = (await projRes.json()) as { projects: Array<{ id: string }> };
    const fileRes = await app.request(`/api/projects/${projects[0].id}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ name: 'Audit Target' }),
    });
    const { file } = (await fileRes.json()) as { file: { id: string } };
    const oldTs = '2025-01-01T00:00:00.000Z';
    db.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(oldTs, file.id);

    // 1. Trigger a 401 unauthorized log
    const unauth = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauth.status, 401);

    // 2. Admin initializes session, opens file in edit mode, calls create_node, closes session
    const patRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ name: 'Audit PAT', scopes: ['designs:write'] }),
    });
    const pat = ((await patRes.json()) as { token: string }).token;

    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;

    await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hub_open_file', arguments: { fileId: file.id, access: 'edit' } },
      }),
    });

    // Verify hub_open_file(edit) updated files.updated_at, then reset to verify create_node updates it independently
    const afterOpen = db.prepare('SELECT updated_at FROM files WHERE id = ?').get(file.id) as { updated_at: string };
    assert.notEqual(afterOpen.updated_at, oldTs);
    db.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(oldTs, file.id);

    await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'create_node', arguments: { type: 'frame' } },
      }),
    });

    // Verify create_node updated files.updated_at independently
    const updatedRow = db.prepare('SELECT updated_at, updated_by FROM files WHERE id = ?').get(file.id) as {
      updated_at: string;
      updated_by: string;
    };
    assert.notEqual(updatedRow.updated_at, oldTs);
    assert.equal(updatedRow.updated_by, admin.user.id);

    // Trigger GET /mcp 400 (missing session header) and DELETE /mcp 204
    const badSse = await app.request('/mcp', {
      method: 'GET',
      headers: { Authorization: `Bearer ${pat}` },
    });
    assert.equal(badSse.status, 400);

    await app.request('/mcp', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${pat}`, 'Mcp-Session-Id': sid },
    });

    // 3. Superadmin sees all logs (including 401, GET 400, DELETE 204 and lifecycle events)
    const adminLogsRes = await app.request('/api/mcp/logs', { headers: { Cookie: admin.cookie } });
    assert.equal(adminLogsRes.status, 200);
    const adminLogs = (await adminLogsRes.json()) as {
      summary: { total: number; errors: number };
      logs: Array<{ httpMethod: string | null; rpcMethod: string | null; toolName: string | null; isError: boolean; httpStatus: number | null }>;
    };
    assert.ok(adminLogs.summary.total >= 7);
    assert.ok(adminLogs.summary.errors >= 2);
    assert.ok(adminLogs.logs.some((l) => l.toolName === 'hub_open_file'));
    assert.ok(adminLogs.logs.some((l) => l.httpMethod === 'GET' && l.httpStatus === 400));
    assert.ok(adminLogs.logs.some((l) => l.httpMethod === 'DELETE' && l.httpStatus === 204));
    assert.ok(adminLogs.logs.some((l) => l.rpcMethod === 'session_closed_by_client'));

    // Filter by tool=create_node
    const toolFilterRes = await app.request('/api/mcp/logs?tool=create_node', { headers: { Cookie: admin.cookie } });
    const toolFilter = (await toolFilterRes.json()) as { logs: Array<{ toolName: string | null }> };
    assert.equal(toolFilter.logs.length, 1);
    assert.equal(toolFilter.logs[0].toolName, 'create_node');

    // Filter onlyErrors=true returns only errors
    const errOnlyRes = await app.request('/api/mcp/logs?onlyErrors=true', { headers: { Cookie: admin.cookie } });
    const errOnly = (await errOnlyRes.json()) as { logs: Array<{ isError: boolean }> };
    assert.ok(errOnly.logs.length >= 2);
    assert.ok(errOnly.logs.every((l) => l.isError));

    // 4. Non-admin member cannot see admin's logs, sees own logs, and cannot clear logs (403)
    const memberLogsRes = await app.request('/api/mcp/logs', { headers: { Cookie: member.cookie } });
    const memberLogs = (await memberLogsRes.json()) as { summary: { total: number }; logs: unknown[] };
    assert.equal(memberLogs.summary.total, 0);
    assert.equal(memberLogs.logs.length, 0);

    const memberPatRes = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: member.cookie },
      body: JSON.stringify({ name: 'Member PAT', scopes: ['designs:read'] }),
    });
    const memberPat = ((await memberPatRes.json()) as { token: string }).token;
    await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberPat}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const memberOwnLogs = (
      await (await app.request('/api/mcp/logs', { headers: { Cookie: member.cookie } })).json()
    ) as { summary: { total: number } };
    assert.ok(memberOwnLogs.summary.total >= 1);

    const forbiddenClear = await app.request('/api/mcp/logs', { method: 'DELETE', headers: { Cookie: member.cookie } });
    assert.equal(forbiddenClear.status, 403);

    const allowedClear = await app.request('/api/mcp/logs', { method: 'DELETE', headers: { Cookie: admin.cookie } });
    assert.equal(allowedClear.status, 200);
  } finally {
    await sessionManager.shutdown();
  }
});
