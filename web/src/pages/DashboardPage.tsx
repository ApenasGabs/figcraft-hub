import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowUpDown,
  Clock,
  FilePlus2,
  FolderInput,
  FolderKanban,
  FolderPlus,
  KeyRound,
  LayoutGrid,
  Layers,
  List,
  Lock,
  LogOut,
  Menu,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Share2,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { MembersModal } from '../components/MembersModal';
import { ProjectMembersModal } from '../components/ProjectMembersModal';
import { ShareFileModal } from '../components/ShareFileModal';
import type { DesignFile, Project, Team, User } from '../types';

interface Props {
  user: User;
  initialNotice?: string | null;
  onDismissNotice?: () => void;
  onOpenFile: (fileId: string) => void;
  onOpenMcpAccess: () => void;
  onLogout: () => void;
}

const LAST_TEAM_KEY = 'figcraft_hub_last_team';
const SORT_KEY = 'figcraft_hub_sort_mode';
const VIEW_MODE_KEY = 'figcraft_hub_view_mode';
const lastProjectKey = (teamId: string) => `figcraft_hub_last_project_${teamId}`;

type SortMode = 'recent' | 'oldest' | 'name-asc' | 'name-desc' | 'project';
type ViewMode = 'grid' | 'list';
type SectionSelection = 'recent' | 'archived' | 'trash' | string;

type ConfirmAction =
  | { kind: 'trash'; file: DesignFile }
  | { kind: 'delete-permanent'; file: DesignFile }
  | { kind: 'empty-trash'; count: number };

function FileThumbnail({ file, compact = false }: { file: DesignFile; compact?: boolean }) {
  const [failed, setFailed] = useState(false);
  const src = `/api/files/${encodeURIComponent(file.id)}/thumbnail?v=${encodeURIComponent(file.updatedAt)}`;

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed) {
    return (
      <Layers
        className={
          compact
            ? 'h-5 w-5 text-indigo-400/60 shrink-0'
            : 'h-9 w-9 text-indigo-400/50 group-hover:text-indigo-400 group-hover:scale-110 transition'
        }
      />
    );
  }

  return (
    <img
      src={src}
      alt={`Prévia de ${file.name}`}
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-full w-full object-cover object-top"
    />
  );
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function DashboardPage({ user, initialNotice, onDismissNotice, onOpenFile, onOpenMcpAccess, onLogout }: Props) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [activeTeamId, setActiveTeamId] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<SectionSelection>('recent');
  const [files, setFiles] = useState<DesignFile[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [showMembers, setShowMembers] = useState(false);
  const [managingProject, setManagingProject] = useState<Project | null>(null);
  const [sharingFile, setSharingFile] = useState<DesignFile | null>(null);
  const [movingFile, setMovingFile] = useState<DesignFile | null>(null);
  const [moveTargetProjectId, setMoveTargetProjectId] = useState('');
  const [movingBusy, setMovingBusy] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>(() => {
    const saved = readStorage(SORT_KEY);
    return saved === 'oldest' || saved === 'name-asc' || saved === 'name-desc' || saved === 'project' ? saved : 'recent';
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() => (readStorage(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid'));
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeTeam = useMemo(() => teams.find((t) => t.id === activeTeamId) || null, [teams, activeTeamId]);
  const isVirtualSection = activeProjectId === 'recent' || activeProjectId === 'archived' || activeProjectId === 'trash';
  const activeProject = useMemo(
    () => (isVirtualSection ? null : projects.find((p) => p.id === activeProjectId) || null),
    [projects, activeProjectId, isVirtualSection]
  );

  const isProjectGuest = activeTeam?.accessScope === 'project';
  const canManageTeam = Boolean(activeTeam && !isProjectGuest && ['owner', 'admin'].includes(activeTeam.role));
  const canCreateProject = Boolean(activeTeam && !isProjectGuest && ['owner', 'admin', 'editor'].includes(activeTeam.role));
  const editableProjects = useMemo(
    () => projects.filter((p) => {
      const r = p.role ?? activeTeam?.role ?? null;
      return Boolean(r && ['owner', 'admin', 'editor'].includes(r));
    }),
    [projects, activeTeam?.role]
  );
  const effectiveRole = activeProject?.role ?? activeTeam?.role ?? null;
  const canEdit = effectiveRole ? ['owner', 'admin', 'editor'].includes(effectiveRole) : false;

  function roleForProject(projectId: string) {
    return projects.find((p) => p.id === projectId)?.role ?? activeTeam?.role ?? null;
  }

  function accessForRole(role: string | null): 'view' | 'comment' | 'edit' {
    if (!role) return 'view';
    if (['owner', 'admin', 'editor'].includes(role)) return 'edit';
    if (role === 'commenter') return 'comment';
    return 'view';
  }

  useEffect(() => {
    if (!movingFile && !confirmAction) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (confirmAction && !confirmBusy) {
        setConfirmAction(null);
      } else if (movingFile && !movingBusy) {
        setMovingFile(null);
        setMoveError(null);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [movingFile, movingBusy, confirmAction, confirmBusy]);

  async function loadTeams(selectTeamId?: string) {
    const res = await api.listTeams();
    setTeams(res.teams);
    if (res.teams.length === 0) {
      setActiveTeamId(null);
      setProjects([]);
      setFiles([]);
      setLoading(false);
      return;
    }
    const storedTeamId = readStorage(LAST_TEAM_KEY);
    let nextTeamId: string;
    if (selectTeamId && res.teams.some((t) => t.id === selectTeamId)) {
      nextTeamId = selectTeamId;
    } else if (activeTeamId && res.teams.some((t) => t.id === activeTeamId)) {
      nextTeamId = activeTeamId;
    } else if (storedTeamId && res.teams.some((t) => t.id === storedTeamId)) {
      nextTeamId = storedTeamId;
    } else {
      nextTeamId = res.teams[0].id;
    }
    writeStorage(LAST_TEAM_KEY, nextTeamId);
    const savedProject = readStorage(lastProjectKey(nextTeamId));
    setActiveTeamId(nextTeamId);
    if (savedProject && !selectTeamId) {
      setActiveProjectId(savedProject);
    }
  }

  async function loadTeamContent(teamId: string, projectSelection: SectionSelection) {
    setLoading(true);
    try {
      const projRes = await api.listProjects(teamId);
      setProjects(projRes.projects);

      let effectiveSelection = projectSelection;
      const isSpecial = effectiveSelection === 'recent' || effectiveSelection === 'archived' || effectiveSelection === 'trash';
      if (!isSpecial && !projRes.projects.some((p) => p.id === effectiveSelection)) {
        effectiveSelection = 'recent';
        setActiveProjectId('recent');
        writeStorage(lastProjectKey(teamId), 'recent');
      }

      const filesRes =
        effectiveSelection === 'recent'
          ? await api.listRecentFiles(teamId)
          : effectiveSelection === 'archived'
            ? await api.listArchivedFiles(teamId)
            : effectiveSelection === 'trash'
              ? await api.listTrashFiles(teamId)
              : await api.listProjectFiles(effectiveSelection);
      setFiles(filesRes.files);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar workspace');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTeams().catch((e) => {
      setError(e instanceof Error ? e.message : 'Erro ao carregar times');
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    if (activeTeamId) {
      loadTeamContent(activeTeamId, activeProjectId);
    }
  }, [activeTeamId, activeProjectId]);

  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? files.filter((f) => f.name.toLowerCase().includes(q) || f.projectName.toLowerCase().includes(q))
      : [...files];

    list.sort((a, b) => {
      if (sortMode === 'oldest') {
        return new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
      }
      if (sortMode === 'name-asc') {
        return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
      }
      if (sortMode === 'name-desc') {
        return b.name.localeCompare(a.name, 'pt-BR', { sensitivity: 'base' });
      }
      if (sortMode === 'project') {
        const projCmp = a.projectName.localeCompare(b.projectName, 'pt-BR', { sensitivity: 'base' });
        if (projCmp !== 0) return projCmp;
      }
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });

    return list;
  }, [files, search, sortMode]);

  function changeSortMode(next: SortMode) {
    setSortMode(next);
    writeStorage(SORT_KEY, next);
  }

  function changeViewMode(next: ViewMode) {
    setViewMode(next);
    writeStorage(VIEW_MODE_KEY, next);
  }

  function selectTeam(teamId: string) {
    writeStorage(LAST_TEAM_KEY, teamId);
    const savedProject = readStorage(lastProjectKey(teamId)) || 'recent';
    setActiveTeamId(teamId);
    setActiveProjectId(savedProject);
  }

  function selectProject(projectId: string | 'recent') {
    if (activeTeamId) {
      writeStorage(lastProjectKey(activeTeamId), projectId);
    }
    setActiveProjectId(projectId);
  }

  async function handleCreateTeam() {
    const name = window.prompt('Nome do novo time:');
    if (!name?.trim()) return;
    try {
      const res = await api.createTeam(name.trim());
      writeStorage(lastProjectKey(res.team.id), 'recent');
      setActiveProjectId('recent');
      await loadTeams(res.team.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar time');
    }
  }

  async function handleCreateProject() {
    if (!activeTeamId) return;
    const name = window.prompt('Nome do novo projeto:');
    if (!name?.trim()) return;
    try {
      const res = await api.createProject(activeTeamId, name.trim());
      selectProject(res.project.id);
      await loadTeamContent(activeTeamId, res.project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar projeto');
    }
  }

  async function handleCreateFile() {
    const targetProjectId = isVirtualSection ? editableProjects[0]?.id : activeProjectId;
    if (!targetProjectId) {
      setError('Nenhum projeto editável disponível para criar um design.');
      return;
    }
    const name = window.prompt('Nome do novo design:', 'Sem título');
    if (!name?.trim()) return;
    try {
      const res = await api.createFile(targetProjectId, name.trim());
      onOpenFile(res.file.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar design');
    }
  }

  async function handleUploadFile(file: File | undefined) {
    if (!file || !activeTeamId) return;
    const targetProjectId = isVirtualSection ? editableProjects[0]?.id : activeProjectId;
    if (!targetProjectId) {
      setError('Nenhum projeto editável disponível para importar um arquivo.');
      return;
    }
    try {
      await api.uploadFile(targetProjectId, file);
      await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao importar .figcraft');
    }
  }

  async function handleRenameFile(file: DesignFile) {
    const next = window.prompt('Novo nome do arquivo:', file.name);
    if (!next?.trim() || next.trim() === file.name) return;
    try {
      await api.renameFile(file.id, next.trim());
      if (activeTeamId) await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao renomear');
    }
  }

  async function handleArchiveToggle(file: DesignFile) {
    if (!activeTeamId) return;
    try {
      await api.archiveFile(file.id, !file.archivedAt);
      await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atualizar arquivamento');
    }
  }

  async function handleRestoreFile(file: DesignFile) {
    if (!activeTeamId) return;
    try {
      await api.restoreFile(file.id);
      await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao restaurar design');
    }
  }

  async function executeConfirmAction() {
    if (!confirmAction || !activeTeamId) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'trash') {
        await api.deleteFile(confirmAction.file.id, false);
      } else if (confirmAction.kind === 'delete-permanent') {
        await api.deleteFile(confirmAction.file.id, true);
      } else {
        await api.emptyTrash(activeTeamId);
      }
      setConfirmAction(null);
      await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao processar exclusão');
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  }

  function renderFileActions(file: DesignFile, compact: boolean) {
    const pad = compact ? 'p-2' : 'p-1.5';
    const icon = compact ? 'h-4 w-4' : 'h-3.5 w-3.5';
    const fileRole = roleForProject(file.projectId);
    const fileCanEdit = Boolean(fileRole && ['owner', 'admin', 'editor'].includes(fileRole));

    if (activeProjectId === 'trash') {
      if (!fileCanEdit) return null;
      return (
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => handleRestoreFile(file)}
            aria-label={`Restaurar ${file.name}`}
            title="Restaurar"
            className={`${pad} rounded-md text-emerald-400 hover:text-emerald-300 hover:bg-zinc-800 cursor-pointer`}
          >
            <RotateCcw className={icon} />
          </button>
          <button
            type="button"
            onClick={() => setConfirmAction({ kind: 'delete-permanent', file })}
            aria-label={`Excluir ${file.name} permanentemente`}
            title="Excluir permanentemente"
            className={`${pad} rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer`}
          >
            <Trash2 className={icon} />
          </button>
        </div>
      );
    }

    return (
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={() => setSharingFile(file)}
          aria-label={`Compartilhar ${file.name}`}
          title="Compartilhar"
          className={`${pad} rounded-md text-zinc-400 hover:text-indigo-300 hover:bg-zinc-800 cursor-pointer`}
        >
          <Share2 className={icon} />
        </button>
        {fileCanEdit && editableProjects.length > 1 && (
          <button
            type="button"
            onClick={() => {
              const fallbackTarget = editableProjects.find((p) => p.id !== file.projectId)?.id || file.projectId;
              setMoveTargetProjectId(fallbackTarget);
              setMoveError(null);
              setMovingFile(file);
            }}
            aria-label={`Mover ${file.name} para outro projeto`}
            title="Mover para projeto"
            className={`${pad} rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer`}
          >
            <FolderInput className={icon} />
          </button>
        )}
        {fileCanEdit && (
          <>
            <button
              type="button"
              onClick={() => handleArchiveToggle(file)}
              aria-label={file.archivedAt ? `Desarquivar ${file.name}` : `Arquivar ${file.name}`}
              title={file.archivedAt ? 'Desarquivar' : 'Arquivar'}
              className={`${pad} rounded-md text-zinc-400 hover:text-amber-300 hover:bg-zinc-800 cursor-pointer`}
            >
              {file.archivedAt ? <ArchiveRestore className={icon} /> : <Archive className={icon} />}
            </button>
            <button
              type="button"
              onClick={() => handleRenameFile(file)}
              aria-label={`Renomear ${file.name}`}
              title="Renomear"
              className={`${pad} rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer`}
            >
              <Pencil className={icon} />
            </button>
            <button
              type="button"
              onClick={() => setConfirmAction({ kind: 'trash', file })}
              aria-label={`Mover ${file.name} para a lixeira`}
              title="Mover para Lixeira"
              className={`${pad} rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer`}
            >
              <Trash2 className={icon} />
            </button>
          </>
        )}
      </div>
    );
  }

  const sidebarContent = (
    <div className="flex flex-col h-full bg-zinc-900 border-r border-zinc-800 w-64">
      <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            <Layers className="h-4 w-4" />
          </div>
          <span className="font-semibold text-sm tracking-tight">FigCraft Hub</span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="Fechar menu lateral"
          className="md:hidden p-1 text-zinc-400 hover:text-white cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Team selector */}
      <div className="p-3 border-b border-zinc-800/80 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Time</span>
          <button
            type="button"
            onClick={handleCreateTeam}
            title="Criar novo time"
            className="text-xs text-indigo-400 hover:text-indigo-300 inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> Novo
          </button>
        </div>
        <select
          aria-label="Selecionar time ativo"
          value={activeTeamId || ''}
          onChange={(e) => selectTeam(e.target.value)}
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-sm font-medium focus:outline-none focus:border-indigo-500"
        >
          {teams.length === 0 && <option value="">Nenhum time</option>}
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.role})
            </option>
          ))}
        </select>
        {activeTeam && !isProjectGuest && (
          <button
            type="button"
            onClick={() => setShowMembers(true)}
            className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 transition cursor-pointer"
          >
            <Users className="h-3.5 w-3.5 text-indigo-400" />
            <span>Membros & Convites ({activeTeam.memberCount})</span>
          </button>
        )}
      </div>

      {/* Navigation & projects */}
      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => {
              selectProject('recent');
              setMobileMenuOpen(false);
            }}
            className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition cursor-pointer ${
              activeProjectId === 'recent'
                ? 'bg-indigo-500/15 text-indigo-300 font-medium'
                : 'text-zinc-300 hover:bg-zinc-800/70'
            }`}
          >
            <Clock className="h-4 w-4" />
            <span>Recentes</span>
          </button>
          <button
            type="button"
            onClick={() => {
              selectProject('archived');
              setMobileMenuOpen(false);
            }}
            className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition cursor-pointer ${
              activeProjectId === 'archived'
                ? 'bg-indigo-500/15 text-indigo-300 font-medium'
                : 'text-zinc-300 hover:bg-zinc-800/70'
            }`}
          >
            <Archive className="h-4 w-4" />
            <span>Arquivados</span>
          </button>
          <button
            type="button"
            onClick={() => {
              selectProject('trash');
              setMobileMenuOpen(false);
            }}
            className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition cursor-pointer ${
              activeProjectId === 'trash'
                ? 'bg-indigo-500/15 text-indigo-300 font-medium'
                : 'text-zinc-300 hover:bg-zinc-800/70'
            }`}
          >
            <Trash2 className="h-4 w-4" />
            <span>Lixeira</span>
          </button>
        </div>

        <div>
          <div className="flex items-center justify-between px-2 mb-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Projetos</span>
            {canCreateProject && (
              <button
                type="button"
                onClick={handleCreateProject}
                aria-label="Criar novo projeto"
                title="Novo projeto"
                className="p-1 rounded text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="space-y-1">
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  selectProject(p.id);
                  setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm transition cursor-pointer ${
                  activeProjectId === p.id
                    ? 'bg-indigo-500/15 text-indigo-300 font-medium'
                    : 'text-zinc-300 hover:bg-zinc-800/70'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <FolderKanban className="h-4 w-4 shrink-0 opacity-70" />
                  <span className="truncate">{p.name}</span>
                </span>
                <span className="text-xs text-zinc-500">{p.fileCount}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* MCP Access shortcut */}
      <div className="px-3 pb-2">
        <button
          type="button"
          onClick={() => {
            setMobileMenuOpen(false);
            onOpenMcpAccess();
          }}
          className="w-full flex items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/70 hover:bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 transition cursor-pointer"
        >
          <KeyRound className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
          <span>Acesso MCP &amp; Tokens</span>
        </button>
      </div>

      {/* User footer */}
      <div className="p-3 border-t border-zinc-800 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium truncate">{user.name}</div>
          <div className="text-[11px] text-zinc-500 truncate">{user.email}</div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          aria-label="Sair da conta"
          title="Sair"
          className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="h-dvh flex bg-zinc-950 text-zinc-100 overflow-hidden">
      {/* Desktop sidebar */}
      <div className="hidden md:flex shrink-0">{sidebarContent}</div>

      {/* Mobile drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div className="relative z-10 flex">{sidebarContent}</div>
          <div className="flex-1 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main area */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <header className="min-h-16 border-b border-zinc-800 px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Abrir menu lateral"
              className="md:hidden p-2 rounded-lg text-zinc-400 hover:bg-zinc-800 cursor-pointer"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <h1 className="text-base font-semibold truncate">
                {activeProject
                  ? activeProject.name
                  : activeProjectId === 'archived'
                    ? 'Designs Arquivados'
                    : activeProjectId === 'trash'
                      ? 'Lixeira'
                      : 'Arquivos Recentes'}
              </h1>
              <p className="text-xs text-zinc-400 truncate">
                {activeTeam
                  ? `${activeTeam.name} · Papel: ${effectiveRole || activeTeam.role}${isProjectGuest ? ' (somente projeto)' : ''}`
                  : loading
                    ? 'Carregando...'
                    : 'Sem times ativos'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <div className="relative flex-1 min-w-40 sm:flex-none">
              <Search className="h-4 w-4 text-zinc-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Buscar designs"
                placeholder="Buscar designs..."
                className="w-full sm:w-44 lg:w-56 rounded-lg border border-zinc-800 bg-zinc-900 pl-9 pr-3 py-1.5 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs">
              <ArrowUpDown className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
              <select
                aria-label="Ordenar designs"
                value={sortMode}
                onChange={(e) => changeSortMode(e.target.value as SortMode)}
                className="bg-transparent text-xs text-zinc-200 focus:outline-none cursor-pointer"
              >
                <option value="recent" className="bg-zinc-900">Mais recentes</option>
                <option value="oldest" className="bg-zinc-900">Mais antigos</option>
                <option value="name-asc" className="bg-zinc-900">Nome (A–Z)</option>
                <option value="name-desc" className="bg-zinc-900">Nome (Z–A)</option>
                <option value="project" className="bg-zinc-900">Projeto</option>
              </select>
            </div>

            <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 shrink-0" role="group" aria-label="Modo de visualização">
              <button
                type="button"
                onClick={() => changeViewMode('grid')}
                aria-label="Visualização em grade"
                aria-pressed={viewMode === 'grid'}
                title="Grade"
                className={`p-1.5 rounded-md cursor-pointer transition ${
                  viewMode === 'grid' ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => changeViewMode('list')}
                aria-label="Visualização em lista"
                aria-pressed={viewMode === 'list'}
                title="Lista"
                className={`p-1.5 rounded-md cursor-pointer transition ${
                  viewMode === 'list' ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>

            {canManageTeam && activeProject && (
              <button
                type="button"
                onClick={() => setManagingProject(activeProject)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 transition cursor-pointer shrink-0"
              >
                <Lock className="h-3.5 w-3.5 text-indigo-400" />
                <span>
                  Acesso{activeProject.projectMemberCount ? ` (${activeProject.projectMemberCount})` : ''}
                </span>
              </button>
            )}
            {canEdit && !isProjectGuest && activeProjectId === 'trash' && files.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmAction({ kind: 'empty-trash', count: files.length })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 hover:bg-red-500/20 px-3 py-2 text-xs font-medium text-red-300 transition cursor-pointer shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Esvaziar lixeira</span>
              </button>
            )}
            {canEdit && activeProjectId !== 'trash' && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".figcraft"
                  className="hidden"
                  onChange={(e) => {
                    handleUploadFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Importar arquivo .figcraft"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 transition cursor-pointer shrink-0"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Importar</span>
                </button>
                <button
                  type="button"
                  onClick={handleCreateFile}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3.5 py-2 text-xs font-medium text-white transition cursor-pointer shrink-0"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  <span>Novo design</span>
                </button>
              </>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          {initialNotice && (
            <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 flex items-center justify-between">
              <span>{initialNotice}</span>
              <button type="button" onClick={onDismissNotice} className="text-xs underline cursor-pointer">
                Fechar
              </button>
            </div>
          )}

          {error && (
            <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300 flex items-center justify-between">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} className="text-xs underline cursor-pointer">
                Fechar
              </button>
            </div>
          )}

          {loading ? (
            <div className="text-sm text-zinc-400">Carregando arquivos...</div>
          ) : !activeTeam ? (
            <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center max-w-md mx-auto mt-10">
              <h2 className="text-base font-medium mb-1">Você ainda não faz parte de nenhum time</h2>
              <p className="text-xs text-zinc-400 mb-5">
                Crie um novo time para organizar seus projetos e arquivos FigCraft.
              </p>
              <button
                type="button"
                onClick={handleCreateTeam}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-medium text-white cursor-pointer"
              >
                <Plus className="h-4 w-4" /> Criar meu primeiro time
              </button>
            </div>
          ) : filteredFiles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center max-w-md mx-auto mt-10">
              <div className="h-12 w-12 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto mb-4 text-indigo-400">
                {activeProjectId === 'trash' ? (
                  <Trash2 className="h-6 w-6" />
                ) : activeProjectId === 'archived' ? (
                  <Archive className="h-6 w-6" />
                ) : (
                  <Layers className="h-6 w-6" />
                )}
              </div>
              <h2 className="text-base font-medium mb-1">
                {activeProjectId === 'trash'
                  ? 'A lixeira está vazia'
                  : activeProjectId === 'archived'
                    ? 'Nenhum design arquivado'
                    : 'Nenhum design ainda'}
              </h2>
              <p className="text-xs text-zinc-400 mb-5">
                {activeProjectId === 'trash'
                  ? 'Designs excluídos ficam aqui até serem restaurados ou removidos permanentemente.'
                  : activeProjectId === 'archived'
                    ? 'Arquive designs que você quer guardar sem apagar nem poluir os projetos ativos.'
                    : 'Crie um novo arquivo FigCraft ou importe um `.figcraft` existente para começar a colaborar.'}
              </p>
              {canEdit && activeProjectId !== 'trash' && activeProjectId !== 'archived' && (
                <button
                  type="button"
                  onClick={handleCreateFile}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-medium text-white cursor-pointer"
                >
                  <FilePlus2 className="h-4 w-4" /> Criar primeiro design
                </button>
              )}
            </div>
          ) : viewMode === 'list' ? (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 divide-y divide-zinc-800/80 overflow-hidden">
              {filteredFiles.map((file) => (
                <div
                  key={file.id}
                  className="group p-3 sm:px-4 flex items-center justify-between gap-3 hover:bg-zinc-900/90 transition"
                >
                  <button
                    type="button"
                    disabled={activeProjectId === 'trash'}
                    onClick={() => onOpenFile(file.id)}
                    aria-label={activeProjectId === 'trash' ? `${file.name} (na lixeira)` : `Abrir design ${file.name}`}
                    className={`flex items-center gap-3 min-w-0 flex-1 text-left ${
                      activeProjectId === 'trash' ? 'cursor-default opacity-75' : 'cursor-pointer'
                    }`}
                  >
                    <div className="h-12 w-16 rounded-lg bg-gradient-to-br from-zinc-900 via-zinc-900 to-indigo-950/40 border border-zinc-800 overflow-hidden flex items-center justify-center shrink-0">
                      <FileThumbnail file={file} compact />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-zinc-100 group-hover:text-indigo-300 transition break-words">
                        {file.name}
                      </div>
                      <div className="text-xs text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                        <span className="rounded bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-400 border border-zinc-800">
                          {file.projectName}
                        </span>
                        <span>
                          {new Date(file.updatedAt).toLocaleDateString('pt-BR')}
                          {file.updatedByName ? ` · ${file.updatedByName}` : ''}
                        </span>
                      </div>
                    </div>
                  </button>
                  {renderFileActions(file, true)}
                </div>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {filteredFiles.map((file) => (
                <div
                  key={file.id}
                  className="group rounded-xl border border-zinc-800 bg-zinc-900/60 hover:border-indigo-500/50 transition overflow-hidden flex flex-col"
                >
                  <button
                    type="button"
                    disabled={activeProjectId === 'trash'}
                    onClick={() => onOpenFile(file.id)}
                    aria-label={activeProjectId === 'trash' ? `${file.name} (na lixeira)` : `Abrir design ${file.name}`}
                    className={`h-40 bg-gradient-to-br from-zinc-900 via-zinc-900 to-indigo-950/40 flex items-center justify-center border-b border-zinc-800/80 relative overflow-hidden ${
                      activeProjectId === 'trash' ? 'cursor-default opacity-75' : 'cursor-pointer'
                    }`}
                  >
                    <FileThumbnail file={file} />
                    <span className="absolute bottom-2 right-2 rounded bg-zinc-950/85 px-2 py-0.5 text-xs text-zinc-300 border border-zinc-800">
                      {file.projectName}
                    </span>
                  </button>
                  <div className="p-3.5 flex items-start justify-between gap-2">
                    <button
                      type="button"
                      disabled={activeProjectId === 'trash'}
                      onClick={() => onOpenFile(file.id)}
                      title={file.name}
                      className={`min-w-0 flex-1 text-left ${
                        activeProjectId === 'trash' ? 'cursor-default' : 'cursor-pointer'
                      }`}
                    >
                      <div className="text-sm font-medium break-words group-hover:text-indigo-300 transition">
                        {file.name}
                      </div>
                      <div className="text-xs text-zinc-500 mt-1">
                        {new Date(file.updatedAt).toLocaleDateString('pt-BR')}
                        {file.updatedByName ? ` · ${file.updatedByName}` : ''}
                      </div>
                    </button>
                    {renderFileActions(file, false)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>

      {showMembers && activeTeam && (
        <MembersModal
          team={activeTeam}
          currentUserId={user.id}
          onClose={() => {
            setShowMembers(false);
            loadTeams(activeTeam.id);
          }}
        />
      )}

      {managingProject && activeTeam && (
        <ProjectMembersModal
          project={managingProject}
          onClose={() => {
            setManagingProject(null);
            loadTeamContent(activeTeam.id, activeProjectId);
          }}
        />
      )}

      {sharingFile && (
        <ShareFileModal
          fileId={sharingFile.id}
          fileName={sharingFile.name}
          maxAccess={accessForRole(roleForProject(sharingFile.projectId))}
          onClose={() => setSharingFile(null)}
        />
      )}

      {movingFile && activeTeam && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => {
            if (!movingBusy) {
              setMovingFile(null);
              setMoveError(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="move-file-title"
            className="w-full max-w-sm rounded-2xl border border-zinc-700/80 bg-zinc-900 p-5 text-zinc-100 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 id="move-file-title" className="text-sm font-semibold truncate">
                Mover arquivo de projeto
              </h2>
              <button
                type="button"
                disabled={movingBusy}
                onClick={() => {
                  setMovingFile(null);
                  setMoveError(null);
                }}
                aria-label="Fechar modal de mover arquivo"
                className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-400 truncate">
              Design: <span className="text-zinc-200 font-medium">{movingFile.name}</span>
            </p>
            <div>
              <label htmlFor="move-project-select" className="block text-[11px] text-zinc-400 mb-1">
                Projeto de destino
              </label>
              <select
                id="move-project-select"
                value={moveTargetProjectId}
                onChange={(e) => setMoveTargetProjectId(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:outline-none focus:border-indigo-500"
              >
                {editableProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.id === movingFile.projectId ? ' (atual)' : ''}
                  </option>
                ))}
              </select>
            </div>
            {moveError && <p className="text-xs text-red-400">{moveError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={movingBusy}
                onClick={() => {
                  setMovingFile(null);
                  setMoveError(null);
                }}
                className="rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={movingBusy || !moveTargetProjectId || moveTargetProjectId === movingFile.projectId}
                onClick={async () => {
                  if (!moveTargetProjectId || moveTargetProjectId === movingFile.projectId) return;
                  setMovingBusy(true);
                  setMoveError(null);
                  try {
                    await api.moveFile(movingFile.id, moveTargetProjectId);
                    setMovingFile(null);
                    await loadTeamContent(activeTeam.id, activeProjectId);
                  } catch (err) {
                    setMoveError(err instanceof Error ? err.message : 'Erro ao mover arquivo');
                  } finally {
                    setMovingBusy(false);
                  }
                }}
                className="rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
              >
                {movingBusy ? 'Movendo...' : 'Mover'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmAction && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => {
            if (!confirmBusy) setConfirmAction(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="confirm-action-title"
            className="w-full max-w-sm rounded-2xl border border-zinc-700/80 bg-zinc-900 p-5 text-zinc-100 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-red-500/15 border border-red-500/30 flex items-center justify-center text-red-400 shrink-0">
                  <AlertTriangle className="h-4 w-4" />
                </div>
                <h2 id="confirm-action-title" className="text-sm font-semibold">
                  {confirmAction.kind === 'trash'
                    ? 'Mover para a Lixeira?'
                    : confirmAction.kind === 'delete-permanent'
                      ? 'Excluir permanentemente?'
                      : 'Esvaziar a Lixeira?'}
                </h2>
              </div>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => setConfirmAction(null)}
                aria-label="Fechar confirmação"
                className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-300 leading-relaxed break-words">
              {confirmAction.kind === 'trash' ? (
                <>
                  O design <span className="font-semibold text-white">{confirmAction.file.name}</span> será movido para a Lixeira e seus links ativos serão revogados. Você poderá restaurá-lo depois.
                </>
              ) : confirmAction.kind === 'delete-permanent' ? (
                <>
                  O design <span className="font-semibold text-white">{confirmAction.file.name}</span> será apagado permanentemente do servidor. Essa ação não pode ser desfeita.
                </>
              ) : (
                <>
                  Todos os <span className="font-semibold text-white">{confirmAction.count}</span> designs na Lixeira serão apagados permanentemente. Essa ação não pode ser desfeita.
                </>
              )}
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => setConfirmAction(null)}
                className="rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={executeConfirmAction}
                className="rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
              >
                {confirmBusy
                  ? 'Processando...'
                  : confirmAction.kind === 'trash'
                    ? 'Mover para Lixeira'
                    : confirmAction.kind === 'delete-permanent'
                      ? 'Excluir para sempre'
                      : 'Esvaziar lixeira'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
