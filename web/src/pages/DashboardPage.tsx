import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  FilePlus2,
  FolderKanban,
  FolderPlus,
  Layers,
  LogOut,
  Menu,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { MembersModal } from '../components/MembersModal';
import type { DesignFile, Project, Team, User } from '../types';

interface Props {
  user: User;
  onOpenFile: (fileId: string) => void;
  onLogout: () => void;
}

export function DashboardPage({ user, onOpenFile, onLogout }: Props) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [activeTeamId, setActiveTeamId] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | 'recent'>('recent');
  const [files, setFiles] = useState<DesignFile[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [showMembers, setShowMembers] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeTeam = useMemo(() => teams.find((t) => t.id === activeTeamId) || null, [teams, activeTeamId]);
  const activeProject = useMemo(
    () => (activeProjectId === 'recent' ? null : projects.find((p) => p.id === activeProjectId) || null),
    [projects, activeProjectId]
  );

  const canEdit = activeTeam ? ['owner', 'admin', 'editor'].includes(activeTeam.role) : false;

  async function loadTeams(selectTeamId?: string) {
    const res = await api.listTeams();
    setTeams(res.teams);
    if (selectTeamId) {
      setActiveTeamId(selectTeamId);
    } else if (!activeTeamId || !res.teams.some((t) => t.id === activeTeamId)) {
      setActiveTeamId(res.teams[0]?.id || null);
    }
  }

  async function loadTeamContent(teamId: string, projectSelection: string | 'recent') {
    setLoading(true);
    try {
      const [projRes, filesRes] = await Promise.all([
        api.listProjects(teamId),
        projectSelection === 'recent' ? api.listRecentFiles(teamId) : api.listProjectFiles(projectSelection),
      ]);
      setProjects(projRes.projects);
      setFiles(filesRes.files);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar workspace');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTeams().catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (activeTeamId) {
      loadTeamContent(activeTeamId, activeProjectId);
    }
  }, [activeTeamId, activeProjectId]);

  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.name.toLowerCase().includes(q) || f.projectName.toLowerCase().includes(q));
  }, [files, search]);

  async function handleCreateTeam() {
    const name = window.prompt('Nome do novo time:');
    if (!name?.trim()) return;
    try {
      const res = await api.createTeam(name.trim());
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
      setActiveProjectId(res.project.id);
      await loadTeamContent(activeTeamId, res.project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar projeto');
    }
  }

  async function handleCreateFile() {
    const targetProjectId = activeProjectId === 'recent' ? projects[0]?.id : activeProjectId;
    if (!targetProjectId) {
      setError('Crie um projeto antes de criar um design.');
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
    const targetProjectId = activeProjectId === 'recent' ? projects[0]?.id : activeProjectId;
    if (!targetProjectId) {
      setError('Crie um projeto antes de importar um arquivo.');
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

  async function handleDeleteFile(file: DesignFile) {
    if (!window.confirm(`Excluir "${file.name}" permanentemente?`)) return;
    try {
      await api.deleteFile(file.id);
      if (activeTeamId) await loadTeamContent(activeTeamId, activeProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao excluir');
    }
  }

  const sidebarContent = (
    <div className="flex flex-col h-full bg-zinc-900/90 border-r border-zinc-800 w-64">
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
          className="md:hidden p-1 text-zinc-400 hover:text-white"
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
          value={activeTeamId || ''}
          onChange={(e) => {
            setActiveTeamId(e.target.value);
            setActiveProjectId('recent');
          }}
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-sm font-medium focus:outline-none focus:border-indigo-500"
        >
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.role})
            </option>
          ))}
        </select>
        {activeTeam && (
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
        <button
          type="button"
          onClick={() => {
            setActiveProjectId('recent');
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

        <div>
          <div className="flex items-center justify-between px-2 mb-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Projetos</span>
            {canEdit && (
              <button
                type="button"
                onClick={handleCreateProject}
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
                  setActiveProjectId(p.id);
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

      {/* User footer */}
      <div className="p-3 border-t border-zinc-800 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium truncate">{user.name}</div>
          <div className="text-[11px] text-zinc-500 truncate">{user.email}</div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          title="Sair"
          className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="h-screen flex bg-zinc-950 text-zinc-100 overflow-hidden">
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
        <header className="h-16 border-b border-zinc-800 px-4 sm:px-6 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden p-2 rounded-lg text-zinc-400 hover:bg-zinc-800"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <h1 className="text-base font-semibold truncate">
                {activeProject ? activeProject.name : 'Arquivos Recentes'}
              </h1>
              <p className="text-xs text-zinc-400 truncate">
                {activeTeam ? `${activeTeam.name} · Papel: ${activeTeam.role}` : 'Carregando...'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative hidden sm:block">
              <Search className="h-4 w-4 text-zinc-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar designs..."
                className="w-48 lg:w-64 rounded-lg border border-zinc-800 bg-zinc-900 pl-9 pr-3 py-1.5 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            {canEdit && (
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
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 transition cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Importar</span>
                </button>
                <button
                  type="button"
                  onClick={handleCreateFile}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3.5 py-2 text-xs font-medium text-white transition cursor-pointer"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  <span>Novo design</span>
                </button>
              </>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          {error && (
            <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300 flex items-center justify-between">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} className="text-xs underline">
                Fechar
              </button>
            </div>
          )}

          {loading ? (
            <div className="text-sm text-zinc-400">Carregando arquivos...</div>
          ) : filteredFiles.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center max-w-md mx-auto mt-10">
              <div className="h-12 w-12 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto mb-4 text-indigo-400">
                <Layers className="h-6 w-6" />
              </div>
              <h2 className="text-base font-medium mb-1">Nenhum design ainda</h2>
              <p className="text-xs text-zinc-400 mb-5">
                Crie um novo arquivo FigCraft ou importe um `.figcraft` existente para começar a colaborar.
              </p>
              {canEdit && (
                <button
                  type="button"
                  onClick={handleCreateFile}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-medium text-white cursor-pointer"
                >
                  <FilePlus2 className="h-4 w-4" /> Criar primeiro design
                </button>
              )}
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
                    onClick={() => onOpenFile(file.id)}
                    className="h-36 bg-gradient-to-br from-zinc-900 via-zinc-900 to-indigo-950/40 flex items-center justify-center border-b border-zinc-800/80 cursor-pointer relative"
                  >
                    <Layers className="h-9 w-9 text-indigo-400/50 group-hover:text-indigo-400 group-hover:scale-110 transition" />
                    <span className="absolute bottom-2 right-2 rounded bg-zinc-950/80 px-2 py-0.5 text-[10px] text-zinc-400 border border-zinc-800">
                      {file.projectName}
                    </span>
                  </button>
                  <div className="p-3.5 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.id)}
                      className="min-w-0 text-left cursor-pointer"
                    >
                      <div className="text-sm font-medium truncate group-hover:text-indigo-300 transition">
                        {file.name}
                      </div>
                      <div className="text-[11px] text-zinc-500 truncate">
                        {new Date(file.updatedAt).toLocaleDateString('pt-BR')}
                        {file.updatedByName ? ` · ${file.updatedByName}` : ''}
                      </div>
                    </button>
                    {canEdit && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleRenameFile(file)}
                          title="Renomear"
                          className="p-1.5 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteFile(file)}
                          title="Excluir"
                          className="p-1.5 rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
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
          onClose={() => {
            setShowMembers(false);
            loadTeams(activeTeam.id);
          }}
        />
      )}
    </div>
  );
}
