import { useEffect, useState } from 'react';
import { Layers, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../api/client';
import type { McpScope, OAuthAuthorizeInfo, User } from '../types';

interface Props {
  user: User;
  onCancelHome: () => void;
}

const SCOPE_LABELS: Record<McpScope, { title: string; description: string }> = {
  'designs:read': {
    title: 'Ler times, projetos e designs',
    description:
      'Listar arquivos aos quais você tem acesso, inspecionar camadas/tokens/comentários e capturar screenshots em modo somente leitura.',
  },
  'designs:write': {
    title: 'Editar e publicar designs',
    description:
      'Abrir arquivos em modo edição (respeitando seu papel no time), criar ou alterar camadas e publicar novos arquivos no Hub.',
  },
};

export function OAuthConsentPage({ user, onCancelHome }: Props) {
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get('client_id') || '';
  const redirectUri = params.get('redirect_uri') || '';
  const scopeParam = params.get('scope') || 'designs:read';
  const state = params.get('state') || undefined;
  const codeChallenge = params.get('code_challenge') || '';
  const resource = params.get('resource') || undefined;

  const [info, setInfo] = useState<OAuthAuthorizeInfo | null>(null);
  const [selectedScopes, setSelectedScopes] = useState<McpScope[]>(['designs:read']);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .getOAuthAuthorizeInfo({ clientId, redirectUri, scope: scopeParam })
      .then((res) => {
        setInfo(res);
        setSelectedScopes(res.requestedScopes);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Solicitação OAuth inválida');
      })
      .finally(() => setLoading(false));
  }, [clientId, redirectUri, scopeParam]);

  function toggleScope(scope: McpScope) {
    if (scope === 'designs:read') return; // read is always baseline
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  }

  async function handleDecision(approve: boolean) {
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.submitOAuthDecision({
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource,
        approve,
        scopes: approve ? selectedScopes : undefined,
      });
      window.location.assign(res.redirectTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível concluir a autorização');
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 space-y-5 shadow-2xl">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            <Layers className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold">Autorizar acesso MCP</h1>
            <p className="text-xs text-zinc-400">Conectado como {user.email}</p>
          </div>
        </div>

        {loading ? (
          <div className="text-sm text-zinc-400 py-6 text-center">Validando solicitação OAuth...</div>
        ) : error && !info ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200 flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={onCancelHome}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-800 py-2 text-sm font-medium hover:bg-zinc-700 cursor-pointer"
            >
              Voltar ao FigCraft Hub
            </button>
          </div>
        ) : info ? (
          <>
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-1">
              <div className="text-xs text-zinc-400">Aplicativo solicitante</div>
              <div className="text-sm font-semibold text-white">{info.client.clientName}</div>
              <div className="text-[11px] text-zinc-500 truncate">Redirecionar para: {info.client.redirectUri}</div>
            </div>

            <div className="space-y-2.5">
              <div className="text-xs font-medium text-zinc-300">Permissões solicitadas</div>
              {info.requestedScopes.map((scope) => {
                const meta = SCOPE_LABELS[scope];
                const checked = selectedScopes.includes(scope);
                return (
                  <label
                    key={scope}
                    className={`flex items-start gap-3 rounded-xl border p-3 transition ${
                      checked
                        ? 'border-indigo-500/40 bg-indigo-500/10'
                        : 'border-zinc-800 bg-zinc-950/40 opacity-75'
                    } ${scope === 'designs:read' ? 'cursor-default' : 'cursor-pointer'}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={scope === 'designs:read'}
                      onChange={() => toggleScope(scope)}
                      className="mt-1 rounded border-zinc-700 bg-zinc-950 text-indigo-500"
                    />
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-zinc-100">{meta.title}</div>
                      <div className="text-[11px] text-zinc-400 leading-relaxed">{meta.description}</div>
                    </div>
                  </label>
                );
              })}
            </div>

            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleDecision(false)}
                className="flex-1 rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 py-2.5 text-sm font-medium text-zinc-200 disabled:opacity-50 cursor-pointer"
              >
                Negar
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleDecision(true)}
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 py-2.5 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
              >
                <ShieldCheck className="h-4 w-4" />
                {submitting ? 'Autorizando...' : 'Autorizar'}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
