import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Share2, X } from 'lucide-react';
import { api } from '../api/client';
import type { ShareLinkResponse } from '../types';

interface Props {
  fileId: string;
  fileName: string;
  maxAccess: 'view' | 'comment' | 'edit';
  onClose: () => void;
}

const ACCESS_OPTIONS: Array<{ value: 'view' | 'comment' | 'edit'; label: string; rank: number }> = [
  { value: 'view', label: 'Somente leitura', rank: 1 },
  { value: 'comment', label: 'Comentar', rank: 2 },
  { value: 'edit', label: 'Editar ao vivo', rank: 3 },
];

const ACCESS_LABEL: Record<'view' | 'comment' | 'edit', string> = {
  view: 'Somente leitura',
  comment: 'Comentar',
  edit: 'Editar ao vivo',
};

const EXPIRY_OPTIONS = [
  { hours: 24, label: '24 horas' },
  { hours: 168, label: '7 dias' },
  { hours: 720, label: '30 dias' },
];

const ACCESS_RANK: Record<'view' | 'comment' | 'edit', number> = {
  view: 1,
  comment: 2,
  edit: 3,
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
}

export function ShareFileModal({ fileId, fileName, maxAccess, onClose }: Props) {
  const allowedOptions = ACCESS_OPTIONS.filter((opt) => opt.rank <= ACCESS_RANK[maxAccess]);
  const [access, setAccess] = useState<'view' | 'comment' | 'edit'>('view');
  const [expiresInHours, setExpiresInHours] = useState(168);
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState<ShareLinkResponse | null>(null);
  const [copiedKey, setCopiedKey] = useState<'hub' | 'share' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const hubUrl = `${window.location.origin}/files/${fileId}`;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [onClose]);

  async function handleCopy(key: 'hub' | 'share', text: string) {
    setError(null);
    const ok = await copyText(text);
    if (!ok) {
      setError('Não foi possível copiar automaticamente. Selecione e copie o link manualmente.');
      return;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopiedKey(key);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
      copyTimerRef.current = null;
    }, 2000);
  }

  async function handleGenerateLink() {
    setError(null);
    setGenerating(true);
    try {
      const res = await api.shareFile(fileId, { access, expiresInHours });
      setGenerated(res);
      await handleCopy('share', res.shareUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao gerar link de compartilhamento');
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
        className="w-full max-w-md rounded-2xl border border-zinc-700/80 bg-zinc-900 text-zinc-100 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Share2 className="h-4 w-4 text-indigo-400 shrink-0" />
            <h2 id="share-modal-title" className="text-sm font-semibold truncate">
              Compartilhar · {fileName}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar modal de compartilhamento"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* Direct Hub link */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="hub-share-url" className="text-xs font-medium text-zinc-200">
                Link do Hub (membros do time)
              </label>
              <span className="text-[11px] text-zinc-500">Requer login</span>
            </div>
            <div className="flex gap-2">
              <input
                id="hub-share-url"
                type="text"
                readOnly
                value={hubUrl}
                className="flex-1 min-w-0 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-300 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleCopy('hub', hubUrl)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-2 text-xs font-medium text-white shrink-0 cursor-pointer"
              >
                {copiedKey === 'hub' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKey === 'hub' ? 'Copiado' : 'Copiar'}</span>
              </button>
            </div>
          </div>

          <div className="border-t border-zinc-800/80" />

          {/* Temporary direct server link */}
          <div className="space-y-3">
            <div>
              <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                <Link2 className="h-3.5 w-3.5 text-emerald-400" />
                <span>Link direto do nosso servidor</span>
              </div>
              <p className="text-[11px] text-zinc-400 mt-0.5">
                Abre direto no FigCraft hospedado aqui (sem limite de 8 MiB e sem enviar arquivos para fora).
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="share-access-select" className="block text-[11px] text-zinc-400 mb-1">
                  Permissão
                </label>
                <select
                  id="share-access-select"
                  value={access}
                  onChange={(e) => {
                    setAccess(e.target.value as 'view' | 'comment' | 'edit');
                    setGenerated(null);
                  }}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 focus:outline-none focus:border-indigo-500"
                >
                  {allowedOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="share-expiry-select" className="block text-[11px] text-zinc-400 mb-1">
                  Validade
                </label>
                <select
                  id="share-expiry-select"
                  value={expiresInHours}
                  onChange={(e) => {
                    setExpiresInHours(Number(e.target.value));
                    setGenerated(null);
                  }}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 focus:outline-none focus:border-indigo-500"
                >
                  {EXPIRY_OPTIONS.map((opt) => (
                    <option key={opt.hours} value={opt.hours}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <button
              type="button"
              disabled={generating}
              onClick={() => void handleGenerateLink()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-emerald-200 transition cursor-pointer"
            >
              <Link2 className="h-3.5 w-3.5" />
              <span>{generating ? 'Gerando link...' : 'Gerar e copiar link direto'}</span>
            </button>

            {error && <p className="text-xs text-red-400">{error}</p>}

            {generated && (
              <div className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                <div className="flex gap-2">
                  <input
                    type="text"
                    readOnly
                    aria-label="Link direto gerado"
                    value={generated.shareUrl}
                    className="flex-1 min-w-0 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-300 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopy('share', generated.shareUrl)}
                    className="inline-flex items-center gap-1 rounded-md bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1.5 text-[11px] font-medium text-zinc-100 shrink-0 cursor-pointer"
                  >
                    {copiedKey === 'share' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedKey === 'share' ? 'Copiado' : 'Copiar'}</span>
                  </button>
                </div>
                <p className="text-[11px] text-zinc-500">
                  {ACCESS_LABEL[generated.access]} · expira em {new Date(generated.expiresAt).toLocaleString('pt-BR')}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
