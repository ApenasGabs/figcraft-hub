import type {
  ApiTokenRecord,
  DesignFile,
  EditorSession,
  McpAuditLogRecord,
  McpAuditSummary,
  McpScope,
  OAuthAuthorizeInfo,
  OAuthClientRecord,
  OAuthGrantSummary,
  Project,
  ProjectInvite,
  ProjectMember,
  ProjectRole,
  ShareLinkResponse,
  Team,
  TeamInvite,
  TeamMember,
  TeamRole,
  User,
} from '../types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Erro HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  authStatus: () => request<{ hasUsers: boolean; inviteOnly: boolean }>('/api/auth/status'),
  me: () => request<{ user: User }>('/api/auth/me'),
  login: (email: string, password: string) =>
    request<{ user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  register: (payload: { name: string; email: string; password: string; inviteToken?: string }) =>
    request<{ user: User }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  listTeams: () => request<{ teams: Team[] }>('/api/teams'),
  createTeam: (name: string) =>
    request<{ team: Team }>('/api/teams', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  listMembers: (teamId: string) =>
    request<{ members: TeamMember[]; invites: TeamInvite[]; currentUserRole: TeamRole }>(
      `/api/teams/${teamId}/members`
    ),
  updateMemberRole: (teamId: string, memberId: string, role: Exclude<TeamRole, 'owner'>) =>
    request<{ ok: boolean }>(`/api/teams/${teamId}/members/${memberId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),
  removeMember: (teamId: string, memberId: string) =>
    request<{ ok: boolean }>(`/api/teams/${teamId}/members/${memberId}`, { method: 'DELETE' }),
  createInvite: (teamId: string, payload: { email?: string; role: Exclude<TeamRole, 'owner'> }) =>
    request<{ invite: TeamInvite }>(`/api/teams/${teamId}/invites`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteInvite: (teamId: string, inviteId: string) =>
    request<{ ok: boolean }>(`/api/teams/${teamId}/invites/${inviteId}`, { method: 'DELETE' }),
  acceptInvite: (token: string) =>
    request<{ ok: boolean; teamId: string }>(`/api/teams/invites/${token}/accept`, { method: 'POST' }),

  listProjects: (teamId: string) => request<{ projects: Project[] }>(`/api/teams/${teamId}/projects`),
  createProject: (teamId: string, name: string, description = '') =>
    request<{ project: Project }>(`/api/teams/${teamId}/projects`, {
      method: 'POST',
      body: JSON.stringify({ name, description }),
    }),
  deleteProject: (projectId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}`, { method: 'DELETE' }),
  listProjectMembers: (projectId: string) =>
    request<{
      project: { id: string; name: string; teamId: string };
      members: ProjectMember[];
      invites: ProjectInvite[];
    }>(`/api/projects/${projectId}/members`),
  addProjectMember: (projectId: string, payload: { email: string; role: ProjectRole }) =>
    request<{ member: ProjectMember }>(`/api/projects/${projectId}/members`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProjectMemberRole: (projectId: string, memberId: string, role: ProjectRole) =>
    request<{ ok: boolean; role: ProjectRole }>(`/api/projects/${projectId}/members/${memberId}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),
  removeProjectMember: (projectId: string, memberId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/members/${memberId}`, { method: 'DELETE' }),
  createProjectInvite: (projectId: string, payload: { email?: string; role: ProjectRole }) =>
    request<{ invite: ProjectInvite }>(`/api/projects/${projectId}/invites`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteProjectInvite: (projectId: string, inviteId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/invites/${inviteId}`, { method: 'DELETE' }),

  listRecentFiles: (teamId: string) => request<{ files: DesignFile[] }>(`/api/teams/${teamId}/files/recent`),
  listArchivedFiles: (teamId: string) => request<{ files: DesignFile[] }>(`/api/teams/${teamId}/files/archived`),
  listTrashFiles: (teamId: string) => request<{ files: DesignFile[] }>(`/api/teams/${teamId}/files/trash`),
  listProjectFiles: (projectId: string) => request<{ files: DesignFile[] }>(`/api/projects/${projectId}/files`),
  createFile: (projectId: string, name: string) =>
    request<{ file: DesignFile }>(`/api/projects/${projectId}/files`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  uploadFile: (projectId: string, file: File, name?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (name) form.append('name', name);
    return request<{ file: DesignFile }>(`/api/projects/${projectId}/files/upload`, {
      method: 'POST',
      body: form,
    });
  },
  renameFile: (fileId: string, name: string) =>
    request<{ ok: boolean; name: string }>(`/api/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  moveFile: (fileId: string, projectId: string) =>
    request<{ ok: boolean; projectId: string; projectName?: string }>(`/api/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify({ projectId }),
    }),
  archiveFile: (fileId: string, archived: boolean) =>
    request<{ ok: boolean; archivedAt: string | null }>(`/api/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived }),
    }),
  restoreFile: (fileId: string) =>
    request<{ ok: boolean }>(`/api/files/${fileId}/restore`, { method: 'POST' }),
  shareFile: (fileId: string, payload: { access: 'view' | 'comment' | 'edit'; expiresInHours: number }) =>
    request<ShareLinkResponse>(`/api/files/${fileId}/share`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteFile: (fileId: string, permanent = false) =>
    request<{ ok: boolean; trashed?: boolean }>(`/api/files/${fileId}${permanent ? '?permanent=true' : ''}`, {
      method: 'DELETE',
    }),
  emptyTrash: (teamId: string) =>
    request<{ ok: boolean; deletedCount: number }>(`/api/teams/${teamId}/files/trash`, {
      method: 'DELETE',
    }),
  openFileSession: (fileId: string) =>
    request<EditorSession>(`/api/files/${fileId}/session`, { method: 'POST' }),

  listTokens: () => request<{ tokens: ApiTokenRecord[]; mcpEndpoint: string }>('/api/tokens'),
  createToken: (payload: { name: string; scopes: McpScope[]; expiresInDays: number | null }) =>
    request<{ token: string; record: ApiTokenRecord }>('/api/tokens', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  revokeToken: (tokenId: string) =>
    request<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),

  listOAuthClients: () => request<{ clients: OAuthClientRecord[] }>('/api/oauth/clients'),
  createOAuthClient: (payload: { clientName: string; redirectUris: string[]; scopes: McpScope[] }) =>
    request<{ client: OAuthClientRecord }>('/api/oauth/clients', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteOAuthClient: (clientId: string) =>
    request<{ ok: boolean }>(`/api/oauth/clients/${encodeURIComponent(clientId)}`, { method: 'DELETE' }),

  listOAuthGrants: () => request<{ grants: OAuthGrantSummary[] }>('/api/oauth/grants'),
  revokeOAuthGrant: (clientId: string) =>
    request<{ ok: boolean }>(`/api/oauth/grants/${encodeURIComponent(clientId)}`, { method: 'DELETE' }),
  getOAuthAuthorizeInfo: (params: { clientId: string; redirectUri: string; scope: string }) => {
    const qs = new URLSearchParams({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      scope: params.scope,
    });
    return request<OAuthAuthorizeInfo>(`/api/oauth/authorize/info?${qs.toString()}`);
  },
  submitOAuthDecision: (payload: {
    client_id: string;
    redirect_uri: string;
    state?: string;
    code_challenge: string;
    code_challenge_method: 'S256';
    resource?: string;
    approve: boolean;
    scopes?: McpScope[];
  }) =>
    request<{ redirectTo: string }>('/api/oauth/authorize/decision', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listMcpLogs: (params?: { onlyErrors?: boolean; tool?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.onlyErrors) qs.set('onlyErrors', 'true');
    if (params?.tool) qs.set('tool', params.tool);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ summary: McpAuditSummary; logs: McpAuditLogRecord[] }>(`/api/mcp/logs${suffix}`);
  },
  clearMcpLogs: () => request<{ ok: boolean; deleted: number }>('/api/mcp/logs', { method: 'DELETE' }),
};
