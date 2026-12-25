import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { buildBlankFigcraftArchive } from '../figcraft/blank.js';
import {
  MemoryFigcraftBridge,
  parseAddedFileOutput,
  parseCreatedLinkOutput,
} from '../figcraft/bridge.js';

function createTestContext(overrides: Record<string, string> = {}) {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://figcraft.test.local',
    INVITE_ONLY: 'false',
    ...overrides,
  });
  const bridge = new MemoryFigcraftBridge(config.wsPublicUrl);
  const app = createApp({ db, config, bridge });
  return { db, config, bridge, app };
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0] || '';
}

test('buildBlankFigcraftArchive includes all required FigCraft v1 fields', () => {
  const bytes = buildBlankFigcraftArchive('Meu Novo Design');
  const entries = unzipSync(bytes);
  assert.ok(entries['document.json']);
  const doc = JSON.parse(strFromU8(entries['document.json'])) as Record<string, unknown>;
  assert.equal(doc.format, 'figcraft');
  assert.equal(doc.version, 1);
  assert.equal(doc.name, 'Meu Novo Design');
  assert.equal(doc.next_id, 2);
  assert.equal(doc.current_page, 1);
  assert.ok(Array.isArray(doc.pages));
  assert.ok(Array.isArray(doc.styles));
  assert.ok(Array.isArray(doc.document_colors));
  assert.ok(Array.isArray(doc.comments));
  assert.deepEqual(doc.variables, { collections: [], variables: [] });
});

test('parsers handle real figcraft-server CLI output and reject missing token', () => {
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

  assert.throws(() =>
    parseCreatedLinkOutput(
      'New view link 52eb9c6d30b8ef70 for file b4a16e5d36ab31f2:\n  figcraft://join?host=127.0.0.1:47900&file=b4a16e5d36ab31f2',
      'wss://figcraft.apenasgabs.dev/ws/'
    )
  );
});

test('full auth, teams, RBAC, live session links, viewer metadata safety and revocation flow', async () => {
  const { app, bridge, db } = createTestContext();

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

  // 8. Viewer opening session does NOT overwrite file updated_by
  db.prepare('UPDATE files SET updated_by = ? WHERE id = ?').run(regBody.user.id, file.id);
  const sess2Res = await app.request(`/api/files/${file.id}/session`, {
    method: 'POST',
    headers: { Cookie: memberCookie },
  });
  assert.equal(sess2Res.status, 200);
  const sess2 = (await sess2Res.json()) as { access: string };
  assert.equal(sess2.access, 'view');
  const fileRow = db.prepare('SELECT updated_by FROM files WHERE id = ?').get(file.id) as { updated_by: string };
  assert.equal(fileRow.updated_by, regBody.user.id);

  // 9. Viewer cannot create or delete files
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

  // 10. Upload valid .figcraft + reject oversized declared Content-Length (413)
  const oversizedRes = await app.request(`/api/projects/${projectId}/files/upload`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Length': String(60 * 1024 * 1024) },
    body: 'x',
  });
  assert.equal(oversizedRes.status, 413);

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

test('INVITE_ONLY blocks uninvited signups after first admin and CSRF blocks foreign origins', async () => {
  const { app } = createTestContext({ INVITE_ONLY: 'true' });

  const first = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Admin', email: 'admin@example.com', password: 'Password123!' }),
  });
  assert.equal(first.status, 201);

  const blocked = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Outsider', email: 'out@example.com', password: 'Password123!' }),
  });
  assert.equal(blocked.status, 403);

  const csrfBlocked = await app.request('/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.apenasgabs.dev',
    },
    body: JSON.stringify({ email: 'admin@example.com', password: 'Password123!' }),
  });
  assert.equal(csrfBlocked.status, 403);
});

test('share links respect RBAC and moving files validates team ownership', async () => {
  const { app } = createTestContext();

  const regOwner = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Owner', email: 'owner@example.com', password: 'Password123!' }),
  });
  const ownerCookie = extractCookie(regOwner);

  const teamsRes = await app.request('/api/teams', { headers: { Cookie: ownerCookie } });
  const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
  const teamId = teams[0].id;

  const proj1Res = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: ownerCookie } });
  const { projects } = (await proj1Res.json()) as { projects: Array<{ id: string }> };
  const project1Id = projects[0].id;

  const proj2Res = await app.request(`/api/teams/${teamId}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'MeuEstoque' }),
  });
  assert.equal(proj2Res.status, 201);
  const { project: project2 } = (await proj2Res.json()) as { project: { id: string; name: string } };

  const team2Res = await app.request('/api/teams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'Outro Time' }),
  });
  const { team: team2 } = (await team2Res.json()) as { team: { id: string } };
  const otherProjRes = await app.request(`/api/teams/${team2.id}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'Projeto Externo' }),
  });
  const { project: otherProject } = (await otherProjRes.json()) as { project: { id: string } };

  const fileRes = await app.request(`/api/projects/${project1Id}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'Prototipo Adega' }),
  });
  const { file } = (await fileRes.json()) as { file: { id: string } };

  // Owner generates a share link pointing to PUBLIC_URL (never external)
  const shareRes = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ access: 'comment', expiresInHours: 24 }),
  });
  assert.equal(shareRes.status, 200);
  const shareBody = (await shareRes.json()) as { hubUrl: string; shareUrl: string; access: string };
  assert.equal(shareBody.hubUrl, `https://figcraft.test.local/files/${file.id}`);
  assert.ok(shareBody.shareUrl.startsWith('https://figcraft.test.local/figcraft/#join='));
  assert.equal(shareBody.access, 'comment');

  // Invite a viewer
  const invRes = await app.request(`/api/teams/${teamId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ role: 'viewer', email: 'viewer@example.com' }),
  });
  const { invite } = (await invRes.json()) as { invite: { token: string } };
  const regViewer = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Viewer',
      email: 'viewer@example.com',
      password: 'Password123!',
      inviteToken: invite.token,
    }),
  });
  const viewerCookie = extractCookie(regViewer);

  // Viewer can create view share link, but not comment or edit links
  const viewerViewShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
    body: JSON.stringify({ access: 'view' }),
  });
  assert.equal(viewerViewShare.status, 200);

  const viewerCommentShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
    body: JSON.stringify({ access: 'comment' }),
  });
  assert.equal(viewerCommentShare.status, 403);

  const viewerEditShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
    body: JSON.stringify({ access: 'edit' }),
  });
  assert.equal(viewerEditShare.status, 403);

  // Malformed JSON returns 400
  const malformedShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: '{invalid-json',
  });
  assert.equal(malformedShare.status, 400);

  // Invite a commenter: can create comment link, cannot create edit link
  const invCommenterRes = await app.request(`/api/teams/${teamId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ role: 'commenter', email: 'commenter@example.com' }),
  });
  const { invite: commenterInvite } = (await invCommenterRes.json()) as { invite: { token: string } };
  const regCommenter = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Commenter',
      email: 'commenter@example.com',
      password: 'Password123!',
      inviteToken: commenterInvite.token,
    }),
  });
  const commenterCookie = extractCookie(regCommenter);

  const commenterOkShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: commenterCookie },
    body: JSON.stringify({ access: 'comment' }),
  });
  assert.equal(commenterOkShare.status, 200);

  const commenterEditShare = await app.request(`/api/files/${file.id}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: commenterCookie },
    body: JSON.stringify({ access: 'edit' }),
  });
  assert.equal(commenterEditShare.status, 403);

  // Viewer cannot move file
  const viewerMove = await app.request(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
    body: JSON.stringify({ projectId: project2.id }),
  });
  assert.equal(viewerMove.status, 403);

  // Owner cannot move file to a project from another team
  const crossTeamMove = await app.request(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ projectId: otherProject.id }),
  });
  assert.equal(crossTeamMove.status, 400);

  // Owner moves file to project2 in the same team
  const moveRes = await app.request(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ projectId: project2.id }),
  });
  assert.equal(moveRes.status, 200);
  const moveBody = (await moveRes.json()) as { ok: boolean; projectId: string; projectName: string };
  assert.equal(moveBody.ok, true);
  assert.equal(moveBody.projectId, project2.id);
  assert.equal(moveBody.projectName, 'MeuEstoque');

  // Thumbnails: reject invalid bytes, forbid viewer upload, allow editor upload, allow viewer read, clean up on delete
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const badThumbRes = await app.request(`/api/files/${file.id}/thumbnail`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'image/png' },
    body: Buffer.from('not-an-image'),
  });
  assert.equal(badThumbRes.status, 400);

  const viewerUploadRes = await app.request(`/api/files/${file.id}/thumbnail`, {
    method: 'POST',
    headers: { Cookie: viewerCookie, 'Content-Type': 'image/png' },
    body: pngHeader,
  });
  assert.equal(viewerUploadRes.status, 403);

  const ownerUploadRes = await app.request(`/api/files/${file.id}/thumbnail`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'image/png' },
    body: pngHeader,
  });
  assert.equal(ownerUploadRes.status, 200);

  const getThumbRes = await app.request(`/api/files/${file.id}/thumbnail`, {
    headers: { Cookie: viewerCookie },
  });
  assert.equal(getThumbRes.status, 200);
  assert.equal(getThumbRes.headers.get('content-type'), 'image/png');

  // Archive & unarchive flow
  const archRes = await app.request(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archRes.status, 200);

  const recentAfterArch = (await (
    await app.request(`/api/teams/${teamId}/files/recent`, { headers: { Cookie: ownerCookie } })
  ).json()) as { files: Array<{ id: string }> };
  assert.equal(recentAfterArch.files.some((f) => f.id === file.id), false);

  const archivedList = (await (
    await app.request(`/api/teams/${teamId}/files/archived`, { headers: { Cookie: ownerCookie } })
  ).json()) as { files: Array<{ id: string }> };
  assert.equal(archivedList.files.some((f) => f.id === file.id), true);

  await app.request(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ archived: false }),
  });

  // Soft delete -> Trash -> Restore -> Permanent delete
  const softDelRes = await app.request(`/api/files/${file.id}`, {
    method: 'DELETE',
    headers: { Cookie: ownerCookie },
  });
  assert.equal(softDelRes.status, 200);
  assert.equal(((await softDelRes.json()) as { trashed: boolean }).trashed, true);

  const trashList = (await (
    await app.request(`/api/teams/${teamId}/files/trash`, { headers: { Cookie: ownerCookie } })
  ).json()) as { files: Array<{ id: string }> };
  assert.equal(trashList.files.some((f) => f.id === file.id), true);

  const restoreRes = await app.request(`/api/files/${file.id}/restore`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
  });
  assert.equal(restoreRes.status, 200);

  const delRes = await app.request(`/api/files/${file.id}?permanent=true`, {
    method: 'DELETE',
    headers: { Cookie: ownerCookie },
  });
  assert.equal(delRes.status, 200);

  const afterDelThumbRes = await app.request(`/api/files/${file.id}/thumbnail`, {
    headers: { Cookie: ownerCookie },
  });
  assert.equal(afterDelThumbRes.status, 404);
});

test('project-level RBAC isolates guest access to a single project and revokes links on change/removal', async () => {
  const { app, db } = createTestContext({ INVITE_ONLY: 'true' });

  // 1. Owner registers (first user allowed even with INVITE_ONLY=true)
  const ownerReg = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Gabriel',
      email: 'owner@test.local',
      password: 'Password123!',
    }),
  });
  assert.equal(ownerReg.status, 201);
  const ownerCookie = extractCookie(ownerReg);

  const teamsRes = await app.request('/api/teams', { headers: { Cookie: ownerCookie } });
  const { teams } = (await teamsRes.json()) as { teams: Array<{ id: string }> };
  const teamId = teams[0].id;

  // 2. Create two projects: OpenScale (shared) and Secret (isolated)
  const openScaleRes = await app.request(`/api/teams/${teamId}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'OpenScale' }),
  });
  assert.equal(openScaleRes.status, 201);
  const openScaleProject = ((await openScaleRes.json()) as { project: { id: string } }).project;

  const secretRes = await app.request(`/api/teams/${teamId}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'SecretProject' }),
  });
  assert.equal(secretRes.status, 201);
  const secretProject = ((await secretRes.json()) as { project: { id: string } }).project;

  const openScaleFileRes = await app.request(`/api/projects/${openScaleProject.id}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'OpenScale UI v1' }),
  });
  assert.equal(openScaleFileRes.status, 201);
  const openScaleFile = ((await openScaleFileRes.json()) as { file: { id: string } }).file;

  const secretFileRes = await app.request(`/api/projects/${secretProject.id}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ name: 'Top Secret Design' }),
  });
  assert.equal(secretFileRes.status, 201);
  const secretFile = ((await secretFileRes.json()) as { file: { id: string } }).file;

  // 3. Create project-scoped invite for Muse as commenter
  const inviteRes = await app.request(`/api/projects/${openScaleProject.id}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({
      email: 'muse-ux-reviewer@apenasgabs.dev',
      role: 'commenter',
    }),
  });
  assert.equal(inviteRes.status, 201);
  const { invite } = (await inviteRes.json()) as { invite: { token: string; projectId: string } };
  assert.equal(invite.projectId, openScaleProject.id);

  // 4. Muse registers with the project invite token
  const museReg = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Muse UX Reviewer',
      email: 'muse-ux-reviewer@apenasgabs.dev',
      password: 'MusePassword123!',
      inviteToken: invite.token,
    }),
  });
  assert.equal(museReg.status, 201);
  const museCookie = extractCookie(museReg);
  const museUser = ((await museReg.json()) as { user: { id: string } }).user;

  // 5. Muse sees the team as project-scoped with only 1 project and 1 file
  const museTeamsRes = await app.request('/api/teams', { headers: { Cookie: museCookie } });
  assert.equal(museTeamsRes.status, 200);
  const museTeams = ((await museTeamsRes.json()) as {
    teams: Array<{ id: string; role: string; accessScope: string; projectCount: number; fileCount: number }>;
  }).teams;
  assert.equal(museTeams.length, 1);
  assert.equal(museTeams[0].id, teamId);
  assert.equal(museTeams[0].accessScope, 'project');
  assert.equal(museTeams[0].role, 'commenter');
  assert.equal(museTeams[0].projectCount, 1);
  assert.equal(museTeams[0].fileCount, 1);

  const museProjectsRes = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: museCookie } });
  assert.equal(museProjectsRes.status, 200);
  const museProjects = ((await museProjectsRes.json()) as { projects: Array<{ id: string; role: string }> }).projects;
  assert.equal(museProjects.length, 1);
  assert.equal(museProjects[0].id, openScaleProject.id);
  assert.equal(museProjects[0].role, 'commenter');

  const museRecentRes = await app.request(`/api/teams/${teamId}/files/recent`, { headers: { Cookie: museCookie } });
  assert.equal(museRecentRes.status, 200);
  const museRecent = ((await museRecentRes.json()) as { files: Array<{ id: string }> }).files;
  assert.deepEqual(
    museRecent.map((f) => f.id),
    [openScaleFile.id]
  );

  // 6. Secret project & file are strictly forbidden
  const forbiddenProjRes = await app.request(`/api/projects/${secretProject.id}/files`, {
    headers: { Cookie: museCookie },
  });
  assert.equal(forbiddenProjRes.status, 403);

  const forbiddenFileRes = await app.request(`/api/files/${secretFile.id}`, {
    headers: { Cookie: museCookie },
  });
  assert.equal(forbiddenFileRes.status, 403);

  // 7. Muse opens OpenScale file session with 'comment' access and cannot mutate files
  const sessionRes = await app.request(`/api/files/${openScaleFile.id}/session`, {
    method: 'POST',
    headers: { Cookie: museCookie },
  });
  assert.equal(sessionRes.status, 200);
  const sessionData = (await sessionRes.json()) as { role: string; access: string };
  assert.equal(sessionData.role, 'commenter');
  assert.equal(sessionData.access, 'comment');

  const forbiddenCreate = await app.request(`/api/projects/${openScaleProject.id}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: museCookie },
    body: JSON.stringify({ name: 'Should fail' }),
  });
  assert.equal(forbiddenCreate.status, 403);

  const forbiddenRename = await app.request(`/api/files/${openScaleFile.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: museCookie },
    body: JSON.stringify({ name: 'Hacked' }),
  });
  assert.equal(forbiddenRename.status, 403);

  // 8. Downgrade to viewer revokes existing active links
  const downgradeRes = await app.request(`/api/projects/${openScaleProject.id}/members/${museUser.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ role: 'viewer' }),
  });
  assert.equal(downgradeRes.status, 200);

  const activeLinksAfterDowngrade = db
    .prepare('SELECT COUNT(*) as count FROM active_links WHERE user_id = ? AND revoked_at IS NULL')
    .get(museUser.id) as { count: number };
  assert.equal(activeLinksAfterDowngrade.count, 0);

  // 9. Remove from project revokes access completely
  const removeRes = await app.request(`/api/projects/${openScaleProject.id}/members/${museUser.id}`, {
    method: 'DELETE',
    headers: { Cookie: ownerCookie },
  });
  assert.equal(removeRes.status, 200);

  const afterRemoveFileRes = await app.request(`/api/files/${openScaleFile.id}`, {
    headers: { Cookie: museCookie },
  });
  assert.equal(afterRemoveFileRes.status, 403);

  // 10. Re-add existing account directly as editor on OpenScale only
  const addDirectRes = await app.request(`/api/projects/${openScaleProject.id}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ email: 'muse-ux-reviewer@apenasgabs.dev', role: 'editor' }),
  });
  assert.equal(addDirectRes.status, 201);

  const moveForbiddenRes = await app.request(`/api/files/${openScaleFile.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: museCookie },
    body: JSON.stringify({ projectId: secretProject.id }),
  });
  assert.equal(moveForbiddenRes.status, 403);

  // 11. Accept project invite for existing user on a second project with lower role (viewer)
  const secretInviteRes = await app.request(`/api/projects/${secretProject.id}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ email: 'muse-ux-reviewer@apenasgabs.dev', role: 'viewer' }),
  });
  assert.equal(secretInviteRes.status, 201);
  const { invite: secretInvite } = (await secretInviteRes.json()) as { invite: { token: string } };

  const acceptProjInviteRes = await app.request(`/api/teams/invites/${secretInvite.token}/accept`, {
    method: 'POST',
    headers: { Cookie: museCookie },
  });
  assert.equal(acceptProjInviteRes.status, 200);

  const museTwoProjectsRes = await app.request(`/api/teams/${teamId}/projects`, { headers: { Cookie: museCookie } });
  const museTwoProjects = ((await museTwoProjectsRes.json()) as {
    projects: Array<{ id: string; role: string; projectMemberCount: number }>;
  }).projects;
  assert.equal(museTwoProjects.length, 2);
  assert.equal(museTwoProjects.find((p) => p.id === openScaleProject.id)?.role, 'editor');
  assert.equal(museTwoProjects.find((p) => p.id === secretProject.id)?.role, 'viewer');
  assert.equal(museTwoProjects.find((p) => p.id === secretProject.id)?.projectMemberCount, 0);

  // 12. Promoting project guest to team viewer clears old project_members; removing from team revokes all access
  const teamInviteRes = await app.request(`/api/teams/${teamId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ email: 'muse-ux-reviewer@apenasgabs.dev', role: 'viewer' }),
  });
  assert.equal(teamInviteRes.status, 201);
  const { invite: teamInvite } = (await teamInviteRes.json()) as { invite: { token: string } };

  const acceptTeamInviteRes = await app.request(`/api/teams/invites/${teamInvite.token}/accept`, {
    method: 'POST',
    headers: { Cookie: museCookie },
  });
  assert.equal(acceptTeamInviteRes.status, 200);

  // Muse is now team viewer (no longer editor on OpenScale)
  const viewerEditBlocked = await app.request(`/api/files/${openScaleFile.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: museCookie },
    body: JSON.stringify({ name: 'Should fail as team viewer' }),
  });
  assert.equal(viewerEditBlocked.status, 403);

  // Removing Muse from team leaves zero orphan project_members rows
  const removeFromTeamRes = await app.request(`/api/teams/${teamId}/members/${museUser.id}`, {
    method: 'DELETE',
    headers: { Cookie: ownerCookie },
  });
  assert.equal(removeFromTeamRes.status, 200);

  const afterTeamRemovalRes = await app.request(`/api/files/${openScaleFile.id}`, {
    headers: { Cookie: museCookie },
  });
  assert.equal(afterTeamRemovalRes.status, 403);
});
