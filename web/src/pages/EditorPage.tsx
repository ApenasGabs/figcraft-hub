import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Hand, Maximize2, MousePointer2, RefreshCw, Share2, Shield } from 'lucide-react';
import { api } from '../api/client';
import { ShareFileModal } from '../components/ShareFileModal';
import type { EditorSession } from '../types';

interface Props {
  fileId: string;
  userName: string;
  onBack: () => void;
}

interface FigcraftScreenshotResult {
  data?: Uint8Array | ArrayBuffer | string;
  format?: string;
}

interface FigcraftControlApi {
  execute: (command: string, params?: Record<string, unknown>) => Promise<unknown>;
  screenshot?: () => Promise<FigcraftScreenshotResult | Uint8Array | ArrayBuffer | string>;
}

function decodeScreenshotBytes(raw: unknown): Uint8Array | null {
  const payload =
    raw && typeof raw === 'object' && 'data' in raw ? (raw as FigcraftScreenshotResult).data : raw;
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (typeof payload === 'string' && payload.length > 0) {
    const base64 = payload.includes(',') ? payload.split(',')[1] : payload;
    const binary = window.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return null;
}

interface FigcraftWindow extends Window {
  figcraft?: FigcraftControlApi;
}

const ACCESS_BADGE: Record<EditorSession['access'], { label: string; className: string }> = {
  edit: { label: 'Edição ao vivo', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  comment: { label: 'Comentários', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  view: { label: 'Somente leitura', className: 'bg-zinc-700/40 text-zinc-300 border-zinc-600/40' },
};

const COMPACT_QUERY = '(max-width: 767px), (pointer: coarse)';

function isCompactViewport() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia(COMPACT_QUERY).matches;
}

export function EditorPage({ fileId, userName, onBack }: Props) {
  const [session, setSession] = useState<EditorSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [iframeKey, setIframeKey] = useState(0);
  const [useFallbackHash, setUseFallbackHash] = useState(false);
  const [joining, setJoining] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [handMode, setHandMode] = useState<boolean>(isCompactViewport);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const joinedSessionRef = useRef<string | null>(null);
  const fitTimersRef = useRef<number[]>([]);

  const runCommand = useCallback(async (command: string, params?: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow as FigcraftWindow | null;
    if (!win?.figcraft?.execute) return false;
    try {
      await win.figcraft.execute(command, params);
      return true;
    } catch {
      return false;
    }
  }, []);

  const clearFitTimers = useCallback(() => {
    for (const id of fitTimersRef.current) {
      window.clearTimeout(id);
    }
    fitTimersRef.current = [];
  }, []);

  useEffect(() => clearFitTimers, [clearFitTimers]);

  const initSession = useCallback(async () => {
    clearFitTimers();
    setError(null);
    setSession(null);
    setUseFallbackHash(false);
    setHandMode(isCompactViewport());
    joinedSessionRef.current = null;
    try {
      const res = await api.openFileSession(fileId);
      setSession(res);
      setIframeKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao abrir sessão do arquivo');
    }
  }, [fileId, clearFitTimers]);

  useEffect(() => {
    let cancelled = false;
    clearFitTimers();
    setError(null);
    setSession(null);
    setUseFallbackHash(false);
    setHandMode(isCompactViewport());
    joinedSessionRef.current = null;
    api
      .openFileSession(fileId)
      .then((res) => {
        if (cancelled) return;
        setSession(res);
        setIframeKey((k) => k + 1);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Erro ao abrir sessão do arquivo');
      });
    return () => {
      cancelled = true;
    };
  }, [fileId, clearFitTimers]);

  const handleToggleHand = useCallback(async () => {
    const next = !handMode;
    const ok = await runCommand('tool.set', { tool: next ? 'hand' : 'move' });
    if (ok) setHandMode(next);
  }, [handMode, runCommand]);

  const handleZoomFit = useCallback(() => {
    void runCommand('view.zoomFit');
  }, [runCommand]);

  const handleIframeLoad = useCallback(() => {
    if (!session || useFallbackHash) return;
    if (joinedSessionRef.current === session.joinUrl) return;

    let cancelled = false;
    setJoining(true);

    const startedAt = Date.now();
    const MAX_WAIT_MS = 20_000;

    const tryJoin = async () => {
      while (!cancelled && Date.now() - startedAt < MAX_WAIT_MS) {
        const win = iframeRef.current?.contentWindow as FigcraftWindow | null;
        if (win?.figcraft?.execute) {
          try {
            // Define o nome antes de entrar: collab.join aceita apenas { link | code }
            // (passar `name` diretamente fazia o comando falhar e cair no fallback #join= que abre o modal)
            if (userName.trim()) {
              await runCommand('pref.userName', { name: userName.trim() });
            }
            await win.figcraft.execute('collab.join', {
              link: session.joinUrl,
            });
            joinedSessionRef.current = session.joinUrl;
            const compact = isCompactViewport();
            if (compact) {
              await runCommand('view.minimize', { on: true });
              const handOk = await runCommand('tool.set', { tool: 'hand' });
              if (!cancelled) setHandMode(handOk);
            }
            await runCommand('view.zoomFit');
            // Re-enquadra após a primeira sincronização de frames/layout da sessão ao vivo
            clearFitTimers();
            fitTimersRef.current = [600, 1800].map((delay) =>
              window.setTimeout(() => {
                if (!cancelled) void runCommand('view.zoomFit');
              }, delay)
            );
            if (session.access !== 'view') {
              const thumbTimer = window.setTimeout(async () => {
                if (cancelled) return;
                try {
                  const shot = await win.figcraft?.screenshot?.();
                  const bytes = decodeScreenshotBytes(shot);
                  if (!bytes || bytes.byteLength === 0 || cancelled) return;
                  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
                    type: 'image/png',
                  });
                  await fetch(`/api/files/${encodeURIComponent(fileId)}/thumbnail`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'image/png' },
                    body: blob,
                  });
                } catch {
                  // Thumbnail capture is best-effort and never blocks editing
                }
              }, 2200);
              fitTimersRef.current.push(thumbTimer);
            }
            if (!cancelled) setJoining(false);
            return;
          } catch (err) {
            console.warn('[figcraft-hub] collab.join falhou, usando fallback #join=', err);
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!cancelled) {
        setJoining(false);
        setUseFallbackHash(true);
        setIframeKey((k) => k + 1);
      }
    };

    void tryJoin();

    return () => {
      cancelled = true;
    };
  }, [session, userName, useFallbackHash, runCommand, clearFitTimers]);

  const badge = session ? ACCESS_BADGE[session.access] : null;
  const iframeSrc = session ? (useFallbackHash ? session.editorIframeUrl : '/figcraft/?control') : '';

  return (
    <div className="h-dvh w-full flex flex-col overflow-hidden bg-zinc-950 text-zinc-100 pb-[env(safe-area-inset-bottom)]">
      <header className="h-11 border-b border-zinc-800 bg-zinc-900 px-3 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Hub</span>
          </button>
          <span className="text-zinc-700">/</span>
          {session ? (
            <div className="text-xs truncate">
              <span className="text-zinc-400">{session.file.teamName}</span>
              <span className="mx-1.5 text-zinc-600">/</span>
              <span className="text-zinc-400">{session.file.projectName}</span>
              <span className="mx-1.5 text-zinc-600">/</span>
              <span className="font-semibold text-zinc-100">{session.file.name}</span>
            </div>
          ) : (
            <span className="text-xs text-zinc-400">Conectando ao FigCraft...</span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {badge && (
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.className}`}
            >
              <Shield className="h-3 w-3" />
              {joining ? 'Abrindo design...' : badge.label}
            </span>
          )}
          {session && !useFallbackHash && !joining && (
            <div className="inline-flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={handleToggleHand}
                aria-label={handMode ? 'Alternar para ferramenta Mover' : 'Alternar para modo Mão (navegar)'}
                aria-pressed={handMode}
                title={handMode ? 'Modo Mão ativo — clique para Mover' : 'Ativar modo Mão (pan)'}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer ${
                  handMode
                    ? 'border-indigo-500/60 bg-indigo-600/20 text-indigo-200'
                    : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white'
                }`}
              >
                {handMode ? <Hand className="h-3.5 w-3.5 sm:h-3 sm:w-3" /> : <MousePointer2 className="h-3.5 w-3.5 sm:h-3 sm:w-3" />}
                <span className="hidden sm:inline">{handMode ? 'Mão' : 'Mover'}</span>
              </button>
              <button
                type="button"
                onClick={handleZoomFit}
                aria-label="Ajustar zoom ao design"
                title="Ajustar à tela (Shift+1)"
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 px-2 py-1 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
              >
                <Maximize2 className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                <span className="hidden sm:inline">Fit</span>
              </button>
            </div>
          )}
          {session && (
            <button
              type="button"
              onClick={() => setShowShare(true)}
              aria-label="Compartilhar link do design"
              title="Compartilhar"
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 px-2 sm:px-2.5 py-1 text-[11px] font-medium text-white cursor-pointer"
            >
              <Share2 className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
              <span className="hidden sm:inline">Compartilhar</span>
            </button>
          )}
          {session && (
            <a
              href={session.joinUrl}
              title="Abrir no app desktop FigCraft"
              className="hidden sm:inline-flex items-center gap-1 rounded-md border border-zinc-700 hover:bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300"
            >
              <ExternalLink className="h-3 w-3" />
              Desktop
            </a>
          )}
          <button
            type="button"
            onClick={initSession}
            aria-label="Reconectar sessão do editor"
            title="Reconectar sessão"
            className="p-1.5 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 relative overflow-hidden bg-zinc-950">
        {error ? (
          <div className="h-full flex flex-col items-center justify-center p-6 text-center">
            <p className="text-sm text-red-400 mb-4">{error}</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onBack}
                className="rounded-lg border border-zinc-700 px-4 py-2 text-xs hover:bg-zinc-800 cursor-pointer"
              >
                Voltar ao Hub
              </button>
              <button
                type="button"
                onClick={initSession}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs text-white hover:bg-indigo-500 cursor-pointer"
              >
                Tentar novamente
              </button>
            </div>
          </div>
        ) : session ? (
          <iframe
            ref={iframeRef}
            key={iframeKey}
            src={iframeSrc}
            onLoad={handleIframeLoad}
            title={session.file.name}
            className="w-full h-full border-0 block"
            allow="clipboard-read; clipboard-write"
          />
        ) : (
          <div className="h-full flex items-center justify-center text-sm text-zinc-400">
            Preparando sessão segura no FigCraft...
          </div>
        )}
      </div>
      {showShare && session && (
        <ShareFileModal
          fileId={session.file.id}
          fileName={session.file.name}
          maxAccess={session.access}
          onClose={() => setShowShare(false)}
        />
      )}
    </div>
  );
}
