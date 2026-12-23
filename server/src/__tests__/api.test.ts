import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { buildBlankFigcraftArchive } from '../figcraft/blank.js';
import {
  MemoryFigcraftBridge,
  parseAddedFileOutput,
  parseCreatedLinkOutput,
} from '../figcraft/bridge.js';

function createTestContext() {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://figcraft.test.local',
    INVITE_ONLY: 'false',
  });
  const bridge = new MemoryFigcraftBridge(config.wsPublicUrl);
  const app = createApp({ db, config, bridge });
  return { db, config, bridge, app };
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0] || '';
}

test('parsers handle real figcraft-server CLI output', () => {
  const addOut = [
    'Added file b4a16e5d36ab31f2 (Teste Hub)',
    'New edit link 7cf3596fea1e32cd for file b4a16e5d36ab31f2:',
    '  figcraft://join?host=127.0.0.1:47900&file=b4a16e5d36ab31f2&token=Ju131vSGcDLgiv09OMfrAg',
  ].join('\n');
  assert.deepEqual(parseAddedFileOutput(addOut), { figcraftFileId: 'b4a16e5d36ab31f2' });

  const linkOut = [
    'New comment link 52eb9c6d30b8ef70 for file b4a16e5d36ab31f2:',
    '  figcraft://join?host=127.0.0.1:47900&file=b4a16e5d36ab31f2&token=9O65IohFtf9pR5T27rX5qA',
    '  ws://127.0.0.1:47900/?file=b4a16e5d36ab31f2&token=9O65IohFtf9pR5T27rX5qA',
  ].join('\n');
  const parsed = parseCreatedLinkOutput(linkOut, 'wss://figcraft.apenasgabs.dev/ws/');
  assert.equal(parsed.linkId, '52eb9c6d30b8ef70');
  assert.ok(parsed.joinUrl.startsWith('figcraft://join?server=wss%3A%2F%2Ffigcraft.apenasgabs.dev%2Fws%2F'));
  assert.ok(parsed.joinUrl.includes('token=9O65IohFtf9pR5T27rX5qA'));
});

test('full auth, teams, RBAC, live session links and revocation flow', async () => {
  const { app, bridge } = createTestContext();

  // 1. Register first user (becomes superadmin + starter team)
  const regRes = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Gabriel',
      email: 'gabs@example.com',
      password: 'Password123!',
    }),
  });
  assert.equal(regRes.status, 201);
  const ownerCookie = extractCookie(regRes);
  assert.ok(ownerCookie.startsWith('figcraft_hub_session='));
  const regBody = (await regRes.json()) as { user: { id: string; isSuperadmin: boolean } };
  assert.equal(regBody.user.isSuperadmin, true);

  // 2. List starter team & project
  const teamsRes = await app.request('/api/teams', { headers: { Cookie: ownerCookie } });
  assert.equal(teamsRes.status, 200);
  const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string; role: string }> };
  assert.equal(teams.length, 1);
  assert.equal(teams[0].role, 'owner');
  const teamId = teams[0].id;

  const projRes = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: ownerCookie } });
  const { projects } = (await projRes.json()) as { projects: Array<{ id: string }> };
  assert.equal(projects.length, 1);
  const projectId = projects[0].id;

  // 3. Create blank FigCraft design file
  const fileRes = await app.request(`/api/projects/${projectId}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'Landing Page v1' }),
  });
  assert.equal(fileRes.status, 201);
  const { file } = (await fileRes.json()) as { file: { id: string; name: string } };
  assert.equal(file.name, 'Landing Page v1');
  assert.equal(bridge.files.size, 1);

  // 4. Create team invite for an editor
  const invRes = await app.request(`/api/teams/${teamId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ role: 'editor', email: 'designer@example.com' }),
  });
  assert.equal(invRes.status, 201);
  const { invite } = (await invRes.json()) as { invite: { token: string } };

  // 5. Register invited user
  const reg2Res = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Designer',
      email: 'designer@example.com',
      password: 'Password123!',
      inviteToken: invite.token,
    }),
  });
  assert.equal(reg2Res.status, 201);
  const memberCookie = extractCookie(reg2Res);
  const reg2Body = (await reg2Res.json()) as { user: { id: string } };
  const memberId = reg2Body.user.id;

  // 6. Editor opens live session -> receives edit access link
  const sess1Res = await app.request(`/api/files/${file.id}/session`, {
    method: 'POST',
    headers: { Cookie: memberCookie },
  });
  assert.equal(sess1Res.status, 200);
  const sess1 = (await sess1Res.json()) as { access: string; editorIframeUrl: string };
  assert.equal(sess1.access, 'edit');
  assert.ok(sess1.editorIframeUrl.startsWith('/figcraft/#join='));
  assert.equal(bridge.links.size, 1);
  const firstLinkId = [...bridge.links.keys()][0];
  assert.equal(bridge.links.get(firstLinkId)?.revoked, false);

  // 7. Owner downgrades member to viewer -> old edit link is immediately revoked!
  const patchRoleRes = await app.request(`/api/teams/${teamId}/members/${memberId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ role: 'viewer' }),
  });
  assert.equal(patchRoleRes.status, 200);
  assert.equal(bridge.links.get(firstLinkId)?.revoked, true);

  // 8. Viewer can open view-only session, but cannot create or delete files
  const sess2Res = await app.request(`/api/files/${file.id}/session`, {
    method: 'POST',
    headers: { Cookie: memberCookie },
  });
  assert.equal(sess2Res.status, 200);
  const sess2 = (await sess2Res.json()) as { access: string };
  assert.equal(sess2.access, 'view');

  const forbiddenCreate = await app.request(`/api/projects/${projectId}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
    body: JSON.stringify({ name: 'Should Fail' }),
  });
  assert.equal(forbiddenCreate.status, 403);

  const forbiddenDelete = await app.request(`/api/files/${file.id}`, {
    method: 'DELETE',
    headers: { Cookie: memberCookie },
  });
  assert.equal(forbiddenDelete.status, 403);

  // 9. Upload a valid .figcraft archive as owner
  const form = new FormData();
  const archive = buildBlankFigcraftArchive('Imported');
  form.append('file', new File([Buffer.from(archive)], 'imported.figcraft', { type: 'application/zip' }));
  const uploadRes = await app.request(`/api/projects/${projectId}/files/upload`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  assert.equal(bridge.files.size, 2);
});
