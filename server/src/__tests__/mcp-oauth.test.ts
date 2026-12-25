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
