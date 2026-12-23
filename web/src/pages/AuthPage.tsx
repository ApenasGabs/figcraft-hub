import { useEffect, useState, type FormEvent } from 'react';
import { Layers, Lock, Mail, Sparkles, User as UserIcon } from 'lucide-react';
import { api } from '../api/client';
import type { User } from '../types';

interface Props {
  inviteToken: string | null;
  onAuthenticated: (user: User, notice?: string) => void;
}

export function AuthPage({ inviteToken, onAuthenticated }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>(inviteToken ? 'register' : 'login');
  const [hasUsers, setHasUsers] = useState(true);
  const [inviteOnly, setInviteOnly] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .authStatus()
      .then((s) => {
        if (!active) return;
        setHasUsers(s.hasUsers);
        setInviteOnly(s.inviteOnly);
        if (!s.hasUsers) setMode('register');
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Erro ao verificar status do servidor');
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res =
        mode === 'login'
          ? await api.login(email, password)
          : await api.register({ name, email, password, inviteToken: inviteToken || undefined });
      let notice: string | undefined;
      if (mode === 'login' && inviteToken) {
        try {
          await api.acceptInvite(inviteToken);
        } catch (inviteErr) {
          notice = inviteErr instanceof Error ? inviteErr.message : 'Não foi possível aceitar o convite';
        }
      }
      onAuthenticated(res.user, notice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao autenticar');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-10 w-10 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            <Layers className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">FigCraft Hub</h1>
            <p className="text-xs text-zinc-400">Workspace colaborativo self-hosted para FigCraft</p>
          </div>
        </div>

        {!hasUsers && (
          <div className="mb-5 rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-3 text-xs text-indigo-200 flex items-start gap-2">
            <Sparkles className="h-4 w-4 mt-0.5 shrink-0 text-indigo-400" />
            <span>Primeiro acesso detectado. Crie a conta administradora inicial do seu workspace.</span>
          </div>
        )}

        {inviteToken && (
          <div className="mb-5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            Você recebeu um convite para entrar em um time. Crie sua conta ou faça login para aceitar.
          </div>
        )}

        <div className="grid grid-cols-2 rounded-lg bg-zinc-950 p-1 mb-6 border border-zinc-800">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError(null);
            }}
            className={`py-2 text-sm font-medium rounded-md transition ${
              mode === 'login' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Entrar
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError(null);
            }}
            disabled={inviteOnly && hasUsers && !inviteToken}
            className={`py-2 text-sm font-medium rounded-md transition disabled:opacity-40 ${
              mode === 'register' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Criar conta
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'register' && (
            <div>
              <label htmlFor="auth-name" className="block text-xs font-medium text-zinc-400 mb-1.5">
                Nome
              </label>
              <div className="relative">
                <UserIcon className="h-4 w-4 text-zinc-500 absolute left-3 top-3" />
                <input
                  id="auth-name"
                  type="text"
                  required
                  minLength={2}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Seu nome"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-9 pr-3 py-2.5 text-sm focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
          )}

          <div>
            <label htmlFor="auth-email" className="block text-xs font-medium text-zinc-400 mb-1.5">
              E-mail
            </label>
            <div className="relative">
              <Mail className="h-4 w-4 text-zinc-500 absolute left-3 top-3" />
              <input
                id="auth-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="voce@exemplo.com"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-9 pr-3 py-2.5 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div>
            <label htmlFor="auth-password" className="block text-xs font-medium text-zinc-400 mb-1.5">
              Senha
            </label>
            <div className="relative">
              <Lock className="h-4 w-4 text-zinc-500 absolute left-3 top-3" />
              <input
                id="auth-password"
                type="password"
                required
                minLength={mode === 'register' ? 8 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'register' ? 'Mínimo 8 caracteres' : '••••••••'}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-9 pr-3 py-2.5 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 py-2.5 text-sm font-medium text-white transition cursor-pointer"
          >
            {loading ? 'Aguarde...' : mode === 'login' ? 'Entrar no workspace' : 'Criar conta e entrar'}
          </button>
        </form>
      </div>
    </div>
  );
}
