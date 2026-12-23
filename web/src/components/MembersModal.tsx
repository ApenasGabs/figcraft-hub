import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Link2, Trash2, UserPlus, X } from 'lucide-react';
import { api } from '../api/client';
import type { Team, TeamInvite, TeamMember, TeamRole } from '../types';

interface Props {
  team: Team;
  currentUserId: string;
  onClose: () => void;
}

const ROLE_LABELS: Record<TeamRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  editor: 'Editor',
  commenter: 'Commenter',
  viewer: 'Viewer',
};

export function MembersModal({ team, currentUserId, onClose }: Props) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [myRole, setMyRole] = useState<TeamRole>(team.role);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<TeamRole, 'owner'>>('editor');
  const [lastCreatedUrl, setLastCreatedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canManage = myRole === 'owner' || myRole === 'admin';

  async function load() {
    const res = await api.listMembers(team.id);
    setMembers(res.members);
    setInvites(res.invites);
    setMyRole(res.currentUserRole);
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Erro ao carregar membros'));
  }, [team.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleCreateInvite(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await api.createInvite(team.id, {
        email: inviteEmail.trim() || undefined,
        role: inviteRole,
      });
      setLastCreatedUrl(res.invite.inviteUrl || `${window.location.origin}/?invite=${res.invite.token}`);
      setInviteEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar convite');
    }
  }

  async function handleRoleChange(memberId: string, role: Exclude<TeamRole, 'owner'>) {
    setError(null);
    try {
      await api.updateMemberRole(team.id, memberId, role);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atualizar papel');
    }
  }

  async function handleRemove(memberId: string) {
    setError(null);
    try {
      await api.removeMember(team.id, memberId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao remover membro');
    }
  }

  async function handleDeleteInvite(inviteId: string) {
    setError(null);
    try {
      await api.deleteInvite(team.id, inviteId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao revogar convite');
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Não foi possível copiar automaticamente. Selecione e copie o link manualmente.');
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="members-modal-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl rounded-2xl border border-zinc-800 bg-zinc-900 text-zinc-100 overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-800">
          <div>
            <h2 id="members-modal-title" className="text-base font-semibold">
              Membros — {team.name}
            </h2>
            <p className="text-xs text-zinc-400">
              Alterar ou remover permissões revoga imediatamente os links ao vivo do usuário.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar modal de membros"
            className="p-1.5 rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-6 max-h-[75vh] overflow-y-auto">
          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          {canManage && (
            <form onSubmit={handleCreateInvite} className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
                <UserPlus className="h-4 w-4 text-indigo-400" />
                <span>Convidar novo membro</span>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  aria-label="E-mail do convidado"
                  placeholder="E-mail (opcional — deixe vazio para link livre)"
                  className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
                />
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as Exclude<TeamRole, 'owner'>)}
                  aria-label="Papel do convidado"
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
                >
                  <option value="admin">Admin</option>
                  <option value="editor">Editor</option>
                  <option value="commenter">Commenter</option>
                  <option value="viewer">Viewer</option>
                </select>
                <button
                  type="submit"
                  className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-medium text-white shrink-0 cursor-pointer"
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
                    onClick={() => copyText(lastCreatedUrl)}
                    className="inline-flex items-center gap-1 rounded bg-emerald-600 hover:bg-emerald-500 px-2 py-1 text-white cursor-pointer"
                  >
                    {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied ? 'Copiado' : 'Copiar'}
                  </button>
                </div>
              )}
            </form>
          )}

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3">
              Membros ({members.length})
            </h3>
            <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800">
              {members.map((m) => (
                <div key={m.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">
                      {m.name} {m.id === currentUserId && <span className="text-xs text-zinc-500">(você)</span>}
                    </div>
                    <div className="text-xs text-zinc-400 truncate">{m.email}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {canManage && m.role !== 'owner' && m.id !== currentUserId ? (
                      <>
                        <select
                          value={m.role}
                          aria-label={`Papel de ${m.name}`}
                          onChange={(e) => handleRoleChange(m.id, e.target.value as Exclude<TeamRole, 'owner'>)}
                          className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs"
                        >
                          <option value="admin">Admin</option>
                          <option value="editor">Editor</option>
                          <option value="commenter">Commenter</option>
                          <option value="viewer">Viewer</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => handleRemove(m.id)}
                          aria-label={`Remover ${m.name}`}
                          title="Remover membro"
                          className="p-1.5 rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </>
                    ) : (
                      <span className="rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-300">
                        {ROLE_LABELS[m.role]}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {canManage && invites.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-3">
                Convites ativos ({invites.length})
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
                          {inv.email || 'Link aberto'} · <span className="text-indigo-400">{inv.role}</span>
                        </div>
                        <div className="text-zinc-500">
                          Expira em {new Date(inv.expiresAt).toLocaleDateString('pt-BR')}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => copyText(url)}
                          aria-label="Copiar link de convite"
                          title="Copiar link"
                          className="p-1.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteInvite(inv.id)}
                          aria-label="Revogar convite"
                          title="Revogar convite"
                          className="p-1.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-red-400 cursor-pointer"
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
