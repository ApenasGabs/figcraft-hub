import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Link2, Lock, Trash2, UserPlus, X } from 'lucide-react';
import { api } from '../api/client';
import type { Project, ProjectInvite, ProjectMember, ProjectRole } from '../types';

interface Props {
  project: Project;
  onClose: () => void;
}

export function ProjectMembersModal({ project, onClose }: Props) {
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [invites, setInvites] = useState<ProjectInvite[]>([]);
  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<ProjectRole>('commenter');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ProjectRole>('commenter');
  const [lastCreatedUrl, setLastCreatedUrl] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const res = await api.listProjectMembers(project.id);
    setMembers(res.members);
    setInvites(res.invites);
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Erro ao carregar acessos do projeto'));
  }, [project.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleAddMember(e: FormEvent) {
    e.preventDefault();
    if (!memberEmail.trim()) return;
    setError(null);
    try {
      await api.addProjectMember(project.id, {
        email: memberEmail.trim(),
        role: memberRole,
      });
      setMemberEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao liberar acesso');
    }
  }

  async function handleCreateInvite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await api.createProjectInvite(project.id, {
        email: inviteEmail.trim() || undefined,
        role: inviteRole,
      });
      setLastCreatedUrl(res.invite.inviteUrl || `${window.location.origin}/?invite=${res.invite.token}`);
      setInviteEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao gerar convite do projeto');
    }
  }

  async function handleRoleChange(memberId: string, role: ProjectRole) {
    setError(null);
    try {
      await api.updateProjectMemberRole(project.id, memberId, role);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atualizar papel');
    }
  }

  async function handleRemove(memberId: string) {
    setError(null);
    try {
      await api.removeProjectMember(project.id, memberId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao remover acesso');
    }
  }

  async function handleDeleteInvite(inviteId: string) {
    setError(null);
    try {
      await api.deleteProjectInvite(project.id, inviteId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao revogar convite');
    }
  }

  async function copyText(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setError('Não foi possível copiar automaticamente. Copie o link manualmente.');
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-members-modal-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl rounded-2xl border border-zinc-800 bg-zinc-900 text-zinc-100 overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-800">
          <div>
            <h2 id="project-members-modal-title" className="text-base font-semibold flex items-center gap-2">
              <Lock className="h-4 w-4 text-indigo-400" />
              <span>Acesso ao Projeto — {project.name}</span>
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Convidados aqui acessam apenas este projeto e não veem os demais projetos do time.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar modal de acesso do projeto"
            className="p-1.5 rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[75vh] overflow-y-auto">
          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <form onSubmit={handleAddMember} className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
              <UserPlus className="h-4 w-4 text-indigo-400" />
              <span>Liberar acesso para conta existente</span>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="email"
                required
                value={memberEmail}
                onChange={(e) => setMemberEmail(e.target.value)}
                aria-label="E-mail da conta existente"
                placeholder="email@exemplo.com"
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
              <select
                value={memberRole}
                onChange={(e) => setMemberRole(e.target.value as ProjectRole)}
                aria-label="Papel do usuário no projeto"
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              >
                <option value="editor">Editor</option>
                <option value="commenter">Commenter</option>
                <option value="viewer">Viewer</option>
              </select>
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-medium text-white shrink-0 cursor-pointer"
              >
                Adicionar
              </button>
            </div>
          </form>

          <form onSubmit={handleCreateInvite} className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
              <Link2 className="h-4 w-4 text-emerald-400" />
              <span>Gerar link de convite exclusivo deste projeto</span>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                aria-label="E-mail do convidado do projeto"
                placeholder="E-mail (opcional — deixe vazio para link livre)"
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as ProjectRole)}
                aria-label="Papel do convite do projeto"
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              >
                <option value="editor">Editor</option>
                <option value="commenter">Commenter</option>
                <option value="viewer">Viewer</option>
              </select>
              <button
                type="submit"
                className="rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 px-4 py-2 text-sm font-medium text-white shrink-0 cursor-pointer"
              >
                Gerar link
              </button>
            </div>
            {lastCreatedUrl && (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                <Link2 className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate flex-1 font-mono">{lastCreatedUrl}</span>
                <button
                  type="button"
                  onClick={() => copyText(lastCreatedUrl, 'last')}
                  className="inline-flex items-center gap-1 rounded bg-emerald-600 hover:bg-emerald-500 px-2 py-1 text-white cursor-pointer"
                >
                  {copiedId === 'last' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copiedId === 'last' ? 'Copiado' : 'Copiar'}
                </button>
              </div>
            )}
          </form>

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3">
              Convidados do projeto ({members.length})
            </h3>
            {members.length === 0 ? (
              <p className="text-xs text-zinc-500 rounded-xl border border-zinc-800/80 px-4 py-3">
                Nenhum convidado específico neste projeto. Apenas membros do time têm acesso.
              </p>
            ) : (
              <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800">
                {members.map((m) => (
                  <div key={m.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium truncate">{m.name}</div>
                      <div className="text-xs text-zinc-400 truncate">{m.email}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <select
                        value={m.role}
                        aria-label={`Papel de ${m.name} no projeto`}
                        onChange={(e) => handleRoleChange(m.id, e.target.value as ProjectRole)}
                        className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs"
                      >
                        <option value="editor">Editor</option>
                        <option value="commenter">Commenter</option>
                        <option value="viewer">Viewer</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => handleRemove(m.id)}
                        aria-label={`Remover acesso de ${m.name}`}
                        title="Remover acesso"
                        className="p-1.5 rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {invites.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3">
                Convites ativos do projeto ({invites.length})
              </h3>
              <div className="space-y-2">
                {invites.map((inv) => {
                  const url = `${window.location.origin}/?invite=${inv.token}`;
                  return (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-200 truncate">
                          {inv.email || 'Link livre'} · <span className="text-indigo-300">{inv.role}</span>
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          Expira em {new Date(inv.expiresAt).toLocaleDateString('pt-BR')}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => copyText(url, inv.id)}
                          className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 px-2 py-1 text-zinc-200 cursor-pointer"
                        >
                          {copiedId === inv.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                          {copiedId === inv.id ? 'Copiado' : 'Copiar'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteInvite(inv.id)}
                          aria-label="Revogar convite do projeto"
                          className="p-1.5 rounded text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
