export type TeamRole = 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer';

export interface User {
  id: string;
  name: string;
  email: string;
  isSuperadmin: boolean;
  createdAt: string;
}

export interface Team {
  id: string;
  name: string;
  slug: string;
  role: TeamRole;
  memberCount: number;
  projectCount: number;
  fileCount: number;
  createdAt: string;
}

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: TeamRole;
  joinedAt: string;
}

export interface TeamInvite {
  id: string;
  token: string;
  email: string | null;
  role: Exclude<TeamRole, 'owner'>;
  expiresAt: string;
  createdAt?: string;
  inviteUrl?: string;
}

export interface Project {
  id: string;
  teamId: string;
  name: string;
  description: string;
  fileCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DesignFile {
  id: string;
  projectId: string;
  projectName: string;
  teamId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  deletedAt?: string | null;
  updatedByName?: string;
}

export interface EditorSession {
  file: {
    id: string;
    name: string;
    projectId: string;
    projectName: string;
    teamId: string;
    teamName: string;
  };
  role: TeamRole;
  access: 'edit' | 'comment' | 'view';
  expiresAt: string;
  joinUrl: string;
  editorIframeUrl: string;
}

export interface ShareLinkResponse {
  hubUrl: string;
  shareUrl: string;
  joinUrl: string;
  access: 'view' | 'comment' | 'edit';
  expiresAt: string;
}
