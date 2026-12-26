import { useEffect, useState } from 'react';
import { Activity, ArrowLeft, Check, Copy, Globe, KeyRound, Plus, RefreshCw, ShieldCheck, Terminal, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type {
  ApiTokenRecord,
  McpAuditLogRecord,
  McpAuditSummary,
  McpScope,
  OAuthClientRecord,
  OAuthGrantSummary,
  User,
} from '../types';

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const OAUTH_PRESETS = [
  { id: 'meta-muse', label: 'Meta Muse', name: 'Meta Muse', redirectUri: 'https://agent.meta.ai/api/hatch/oauth/callback' },
  { id: 'claude-web', label: 'Claude.ai', name: 'Claude Web', redirectUri: 'https://claude.ai/api/mcp/auth_callback' },
  { id: 'custom', label: 'Personalizado', name: '', redirectUri: '' },
] as const;

interface Props {
  user: User;
  onBack: () => void;
}

export function McpAccessPage({ user, onBack }: Props) {
  const [mcpEndpoint, setMcpEndpoint] = useState(`${window.location.origin}/mcp`);
  const [tokens, setTokens] = useState<ApiTokenRecord[]>([]);
  const [clients, setClients] = useState<OAuthClientRecord[]>([]);
  const [grants, setGrants] = useState<OAuthGrantSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [allowWrite, setAllowWrite] = useState(false);
  const [expiresInDays, setExpiresInDays] = useState<string>('90');
  const [creating, setCreating] = useState(false);
  const [newTokenValue, setNewTokenValue] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [clientPreset, setClientPreset] = useState<string>('meta-muse');
  const [clientName, setClientName] = useState('Meta Muse');
  const [clientRedirectUri, setClientRedirectUri] = useState('https://agent.meta.ai/api/hatch/oauth/callback');
  const [creatingClient, setCreatingClient] = useState(false);

  const [logs, setLogs] = useState<McpAuditLogRecord[]>([]);
  const [logSummary, setLogSummary] = useState<McpAuditSummary | null>(null);
  const [logsOnlyErrors, setLogsOnlyErrors] = useState(false);
  const [logsToolFilter, setLogsToolFilter] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);

  async function loadLogs(onlyErrors = logsOnlyErrors, tool = logsToolFilter) {
    setLogsLoading(true);
    try {
      const res = await api.listMcpLogs({ onlyErrors, tool: tool.trim() || undefined, limit: 100 });
      setLogs(res.logs);
      setLogSummary(res.summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar logs MCP');
    } finally {
      setLogsLoading(false);
    }
  }

  async function handleClearLogs() {
    if (!window.confirm('Deseja limpar todo o histórico de logs MCP? Esta ação não pode ser desfeita.')) {
      return;
    }
    setError(null);
    try {
      await api.clearMcpLogs();
      await loadLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao limpar logs MCP');
    }
  }

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      const [tokenRes, clientRes, grantRes] = await Promise.all([
        api.listTokens(),
        api.listOAuthClients(),
        api.listOAuthGrants(),
      ]);
      setTokens(tokenRes.tokens);
      setMcpEndpoint(tokenRes.mcpEndpoint || `${window.location.origin}/mcp`);
      setClients(clientRes.clients);
      setGrants(grantRes.grants);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar configurações de acesso MCP');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
    void loadLogs(false, '');
  }, []);

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // ignore clipboard errors
    }
  }

  async function handleCreateToken(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const scopes: McpScope[] = allowWrite ? ['designs:read', 'designs:write'] : ['designs:read'];
      const days = expiresInDays === 'never' ? null : Number.parseInt(expiresInDays, 10);
      const res = await api.createToken({ name: name.trim(), scopes, expiresInDays: days });
      setNewTokenValue(res.token);
      setName('');
      setAllowWrite(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar token');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevokeToken(tokenId: string) {
    setError(null);
    try {
      await api.revokeToken(tokenId);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao revogar token');
    }
  }

  async function handleRevokeGrant(clientId: string) {
    setError(null);
    try {
      await api.revokeOAuthGrant(clientId);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao revogar aplicativo OAuth');
    }
  }

  function handleSelectPreset(presetId: string) {
    setClientPreset(presetId);
    const preset = OAUTH_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      setClientName(preset.name);
      setClientRedirectUri(preset.redirectUri);
    }
  }

  async function handleCreateOAuthClient(e: React.FormEvent) {
    e.preventDefault();
    if (!clientName.trim() || !clientRedirectUri.trim()) return;
    setCreatingClient(true);
    setError(null);
    try {
      await api.createOAuthClient({
        clientName: clientName.trim(),
        redirectUris: [clientRedirectUri.trim()],
        scopes: ['designs:read', 'designs:write'],
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao registrar cliente OAuth');
    } finally {
      setCreatingClient(false);
    }
  }

  async function handleDeleteOAuthClient(clientId: string) {
    setError(null);
    try {
      await api.deleteOAuthClient(clientId);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao remover cliente OAuth');
    }
  }

  const claudeCliSnippet = `claude mcp add --transport http figcraft ${mcpEndpoint} --header "Authorization: Bearer ${newTokenValue || '<SEU_TOKEN>'}"`;

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800 bg-zinc-900 sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Voltar
            </button>
            <div>
              <h1 className="text-sm font-semibold">Acesso MCP &amp; Tokens</h1>
              <p className="text-xs text-zinc-400">Conecte Claude.ai, Claude Code, Meta Muse e outros agentes remotos</p>
            </div>
          </div>
          <div className="text-xs text-zinc-400 hidden sm:block">{user.email}</div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-6 space-y-6">
        {error && (
          <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">{error}</div>
        )}

        {/* Remote MCP Endpoint */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 rounded-xl bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center text-indigo-400 shrink-0">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold">Endpoint Remote MCP (Streamable HTTP + OAuth 2.1)</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Para agentes web com OAuth automático (Claude.ai, Claude Code Web, Meta Muse), basta informar a URL abaixo.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-indigo-300 overflow-x-auto">
              {mcpEndpoint}
            </code>
            <button
              type="button"
              onClick={() => copyText('endpoint', mcpEndpoint)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium hover:bg-zinc-700 cursor-pointer shrink-0"
            >
              {copiedKey === 'endpoint' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedKey === 'endpoint' ? 'Copiado' : 'Copiar'}
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs text-zinc-400">
              <Terminal className="h-3.5 w-3.5" /> Claude Code CLI (com Personal Access Token)
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-300 overflow-x-auto whitespace-nowrap">
                {claudeCliSnippet}
              </code>
              <button
                type="button"
                onClick={() => copyText('cli', claudeCliSnippet)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium hover:bg-zinc-700 cursor-pointer shrink-0"
              >
                {copiedKey === 'cli' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedKey === 'cli' ? 'Copiado' : 'Copiar'}
              </button>
            </div>
          </div>
        </section>

        {/* Personal Access Tokens */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold">Personal Access Tokens (Bearer)</h2>
          </div>

          {newTokenValue && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-2">
              <div className="text-xs font-semibold text-emerald-300">
                Token criado! Copie agora — ele não será exibido novamente.
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-lg bg-zinc-950/90 border border-emerald-500/30 px-3 py-2 text-xs text-emerald-200 overflow-x-auto">
                  {newTokenValue}
                </code>
                <button
                  type="button"
                  onClick={() => copyText('new-token', newTokenValue)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-2 text-xs font-medium text-white cursor-pointer shrink-0"
                >
                  {copiedKey === 'new-token' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKey === 'new-token' ? 'Copiado' : 'Copiar'}
                </button>
              </div>
            </div>
          )}

          <form onSubmit={handleCreateToken} className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-5">
              <label className="block text-xs text-zinc-400 mb-1">Nome do token</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={80}
                placeholder="Ex: Claude Code Notebook"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="sm:col-span-3">
              <label className="block text-xs text-zinc-400 mb-1">Validade</label>
              <select
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-sm focus:outline-none focus:border-indigo-500"
              >
                <option value="30">30 dias</option>
                <option value="90">90 dias</option>
                <option value="365">1 ano</option>
                <option value="never">Sem expiração</option>
              </select>
            </div>

            <div className="sm:col-span-4 flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allowWrite}
                  onChange={(e) => setAllowWrite(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-950 text-indigo-500 focus:ring-indigo-500"
                />
                Permitir escrita
              </label>

              <button
                type="submit"
                disabled={creating || !name.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-white cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" /> Gerar
              </button>
            </div>
          </form>

          {loading ? (
            <div className="text-xs text-zinc-500 py-2">Carregando tokens...</div>
          ) : tokens.length === 0 ? (
            <div className="text-xs text-zinc-500 py-2">Nenhum Personal Access Token criado ainda.</div>
          ) : (
            <div className="divide-y divide-zinc-800/80 border border-zinc-800 rounded-xl overflow-hidden">
              {tokens.map((t) => (
                <div key={t.id} className="px-4 py-3 flex items-center justify-between gap-3 bg-zinc-950/40">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium">{t.name}</span>
                      <code className="text-xs text-zinc-400 bg-zinc-900 px-1.5 py-0.5 rounded">{t.tokenPrefix}…</code>
                      {t.scopes.map((s) => (
                        <span
                          key={s}
                          className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                            s === 'designs:write'
                              ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                              : 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/30'
                          }`}
                        >
                          {s}
                        </span>
                      ))}
                      {t.revokedAt && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-red-500/15 text-red-300">Revogado</span>
                      )}
                    </div>
                    <div className="text-xs text-zinc-500 mt-0.5">
                      Criado em {new Date(t.createdAt).toLocaleDateString('pt-BR')}
                      {t.expiresAt ? ` · Expira em ${new Date(t.expiresAt).toLocaleDateString('pt-BR')}` : ' · Sem expiração'}
                      {t.lastUsedAt ? ` · Último uso ${new Date(t.lastUsedAt).toLocaleString('pt-BR')}` : ''}
                    </div>
                  </div>
                  {!t.revokedAt && (
                    <button
                      type="button"
                      onClick={() => handleRevokeToken(t.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-red-300 hover:border-red-500/40 cursor-pointer shrink-0"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Revogar
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* OAuth Clients (Client ID) */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
          <div className="flex items-start gap-2.5">
            <Globe className="h-4 w-4 text-indigo-400 mt-0.5 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold">Clientes OAuth (ID do cliente)</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Use estes IDs em agentes que pedem o campo &ldquo;ID do cliente&rdquo; manualmente (como o Meta Muse).
              </p>
            </div>
          </div>

          <form onSubmit={handleCreateOAuthClient} className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-3">
              <label className="block text-xs text-zinc-400 mb-1">Preset</label>
              <select
                value={clientPreset}
                onChange={(e) => handleSelectPreset(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-sm focus:outline-none focus:border-indigo-500"
              >
                {OAUTH_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-3">
              <label className="block text-xs text-zinc-400 mb-1">Nome do cliente</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={120}
                placeholder="Ex: Meta Muse"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="sm:col-span-4">
              <label className="block text-xs text-zinc-400 mb-1">Redirect URI (Callback)</label>
              <input
                type="url"
                required
                placeholder="https://agent.meta.ai/api/hatch/oauth/callback"
                value={clientRedirectUri}
                onChange={(e) => setClientRedirectUri(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={creatingClient || !clientName.trim() || !clientRedirectUri.trim()}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3 py-2 text-xs font-medium text-white cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" /> Registrar
              </button>
            </div>
          </form>

          {loading ? (
            <div className="text-xs text-zinc-500 py-2">Carregando clientes OAuth...</div>
          ) : clients.length === 0 ? (
            <div className="text-xs text-zinc-500 py-2">Nenhum cliente OAuth registrado ainda.</div>
          ) : (
            <div className="divide-y divide-zinc-800/80 border border-zinc-800 rounded-xl overflow-hidden">
              {clients.map((cl) => (
                <div key={cl.clientId} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-zinc-950/40">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium">{cl.clientName}</span>
                      <code className="text-xs text-indigo-300 bg-zinc-900 px-2 py-0.5 rounded break-all">{cl.clientId}</code>
                    </div>
                    <div className="text-xs text-zinc-500 truncate">
                      Callback: {cl.redirectUris.join(', ')}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => copyText(`client-${cl.clientId}`, cl.clientId)}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-700 cursor-pointer"
                    >
                      {copiedKey === `client-${cl.clientId}` ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedKey === `client-${cl.clientId}` ? 'Copiado' : 'Copiar ID'}
                    </button>
                    {user.isSuperadmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteOAuthClient(cl.clientId)}
                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-red-300 hover:border-red-500/40 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Remover
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Connected OAuth Applications */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-3">
          <h2 className="text-sm font-semibold">Aplicativos OAuth Conectados</h2>
          {loading ? (
            <div className="text-xs text-zinc-500">Carregando aplicativos...</div>
          ) : grants.length === 0 ? (
            <div className="text-xs text-zinc-500">Nenhum agente conectado via OAuth 2.1 no momento.</div>
          ) : (
            <div className="divide-y divide-zinc-800/80 border border-zinc-800 rounded-xl overflow-hidden">
              {grants.map((g) => (
                <div key={g.clientId} className="px-4 py-3 flex items-center justify-between gap-3 bg-zinc-950/40">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium">{g.clientName}</span>
                      {g.scopes.map((s) => (
                        <span
                          key={s}
                          className="text-xs px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30"
                        >
                          {s}
                        </span>
                      ))}
                    </div>
                    <div className="text-xs text-zinc-500 mt-0.5">
                      Autorizado em {new Date(g.createdAt).toLocaleDateString('pt-BR')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRevokeGrant(g.clientId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-red-300 hover:border-red-500/40 cursor-pointer shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Revogar acesso
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* MCP Audit Logs & Diagnostics */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Activity className="h-4 w-4 text-indigo-400 mt-0.5 shrink-0" />
              <div>
                <h2 className="text-sm font-semibold">Logs &amp; Diagnóstico MCP</h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Histórico persistente de chamadas, latência, volume de dados e erros/evictions das sessões remotas.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void loadLogs()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? 'animate-spin' : ''}`} /> Atualizar
              </button>
              <button
                type="button"
                onClick={() => copyText('logs-json', JSON.stringify({ summary: logSummary, logs }, null, 2))}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
              >
                {copiedKey === 'logs-json' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedKey === 'logs-json' ? 'Copiado' : 'Copiar JSON'}
              </button>
              {user.isSuperadmin && (
                <button
                  type="button"
                  onClick={handleClearLogs}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-red-300 hover:border-red-500/40 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Limpar
                </button>
              )}
            </div>
          </div>

          {logSummary && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div className="text-xs text-zinc-400">Chamadas</div>
                <div className="text-lg font-semibold mt-0.5">{logSummary.total}</div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div className="text-xs text-zinc-400">Erros</div>
                <div className={`text-lg font-semibold mt-0.5 ${logSummary.errors > 0 ? 'text-red-400' : 'text-emerald-400'}`}>
                  {logSummary.errors}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div className="text-xs text-zinc-400">Latência média</div>
                <div className="text-lg font-semibold mt-0.5">{logSummary.avgDurationMs} ms</div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div className="text-xs text-zinc-400">Volume enviado</div>
                <div className="text-lg font-semibold mt-0.5">{formatBytes(logSummary.totalBytes)}</div>
              </div>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadLogs(logsOnlyErrors, logsToolFilter);
            }}
            className="flex flex-col sm:flex-row sm:items-center gap-3"
          >
            <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none shrink-0">
              <input
                type="checkbox"
                checked={logsOnlyErrors}
                onChange={(e) => {
                  const next = e.target.checked;
                  setLogsOnlyErrors(next);
                  void loadLogs(next, logsToolFilter);
                }}
                className="rounded border-zinc-700 bg-zinc-950 text-indigo-500"
              />
              Somente erros
            </label>
            <div className="flex items-center gap-2 flex-1">
              <input
                type="text"
                aria-label="Filtrar logs por tool ou comando"
                placeholder="Filtrar por tool ou comando (ex: hub_open_file, inspect_document)"
                value={logsToolFilter}
                onChange={(e) => setLogsToolFilter(e.target.value)}
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                className="rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 px-3 py-2 text-xs font-medium cursor-pointer shrink-0"
              >
                Filtrar
              </button>
            </div>
          </form>

          {logsLoading && logs.length === 0 ? (
            <div className="text-xs text-zinc-500 py-2">Carregando logs...</div>
          ) : logs.length === 0 ? (
            <div className="text-xs text-zinc-500 py-2">Nenhum evento MCP registrado para os filtros selecionados.</div>
          ) : (
            <div className="divide-y divide-zinc-800/80 border border-zinc-800 rounded-xl overflow-hidden max-h-96 overflow-y-auto">
              {logs.map((entry) => {
                const label = entry.commandId
                  ? `${entry.toolName}:${entry.commandId}`
                  : entry.toolName || entry.rpcMethod || entry.httpMethod || 'mcp';
                return (
                  <div key={entry.id} className="px-4 py-2.5 bg-zinc-950/40 space-y-1">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span
                          className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                            entry.isError
                              ? 'bg-red-500/15 text-red-300 border border-red-500/30'
                              : entry.eventType === 'lifecycle'
                                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          }`}
                        >
                          {entry.isError ? 'ERRO' : entry.eventType === 'lifecycle' ? 'SESSÃO' : 'OK'}
                        </span>
                        <code className="text-xs text-zinc-200 break-all">{label}</code>
                        {entry.httpStatus && <span className="text-xs text-zinc-500">HTTP {entry.httpStatus}</span>}
                        {entry.rpcErrorCode !== null && (
                          <span className="text-xs text-red-400">RPC {entry.rpcErrorCode}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-xs text-zinc-500 shrink-0">
                        {entry.durationMs !== null && <span>{entry.durationMs} ms</span>}
                        {entry.responseBytes !== null && entry.responseBytes > 0 && (
                          <span>{formatBytes(entry.responseBytes)}</span>
                        )}
                        <span>{new Date(entry.createdAt).toLocaleString('pt-BR')}</span>
                      </div>
                    </div>
                    {entry.errorMessage && (
                      <div className="text-xs text-red-300 break-words">{entry.errorMessage}</div>
                    )}
                    <div className="text-xs text-zinc-500 flex items-center gap-2 flex-wrap">
                      {entry.userEmail && <span>{entry.userEmail}</span>}
                      {entry.sessionId && <span>sessão {entry.sessionId.slice(0, 8)}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
