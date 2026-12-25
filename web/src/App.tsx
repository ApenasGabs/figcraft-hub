import { useEffect, useState } from 'react';
import { api } from './api/client';
import { AuthPage } from './pages/AuthPage';
import { DashboardPage } from './pages/DashboardPage';
import { EditorPage } from './pages/EditorPage';
import { McpAccessPage } from './pages/McpAccessPage';
import { OAuthConsentPage } from './pages/OAuthConsentPage';
import type { User } from './types';

function parseRoute() {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const match = path.match(/^\/editor\/([^/]+)$/);
  return {
    editorFileId: match ? decodeURIComponent(match[1]) : null,
    isOAuthConsent: path === '/oauth/consent',
    isMcpAccess: path === '/mcp-access',
    inviteToken: params.get('invite'),
  };
}

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [route, setRoute] = useState(parseRoute);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  useEffect(() => {
    const onPop = () => setRoute(parseRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    api
      .me()
      .then(async (res) => {
        if (route.inviteToken) {
          try {
            await api.acceptInvite(route.inviteToken);
          } catch (err) {
            setInviteNotice(err instanceof Error ? err.message : 'Não foi possível aceitar o convite');
          }
          window.history.replaceState({}, '', '/');
          setRoute({ editorFileId: null, isOAuthConsent: false, isMcpAccess: false, inviteToken: null });
        }
        setUser(res.user);
      })
      .catch(() => setUser(null))
      .finally(() => setChecking(false));
  }, []);

  function navigate(path: string) {
    window.history.pushState({}, '', path);
    setRoute(parseRoute());
  }

  if (checking) {
    return (
      <div className="h-screen bg-zinc-950 text-zinc-400 flex items-center justify-center text-sm">
        Carregando FigCraft Hub...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPage
        inviteToken={route.inviteToken}
        onAuthenticated={(u, notice) => {
          if (notice) setInviteNotice(notice);
          setUser(u);
          if (route.inviteToken) {
            window.history.replaceState({}, '', '/');
            setRoute({ editorFileId: null, isOAuthConsent: false, isMcpAccess: false, inviteToken: null });
          }
        }}
      />
    );
  }

  if (route.isOAuthConsent) {
    return <OAuthConsentPage user={user} onCancelHome={() => navigate('/')} />;
  }

  if (route.isMcpAccess) {
    return <McpAccessPage user={user} onBack={() => navigate('/')} />;
  }

  if (route.editorFileId) {
    return <EditorPage fileId={route.editorFileId} userName={user.name} onBack={() => navigate('/')} />;
  }

  return (
    <DashboardPage
      user={user}
      initialNotice={inviteNotice}
      onDismissNotice={() => setInviteNotice(null)}
      onOpenFile={(fileId) => navigate(`/editor/${encodeURIComponent(fileId)}`)}
      onOpenMcpAccess={() => navigate('/mcp-access')}
      onLogout={async () => {
        await api.logout();
        setUser(null);
        navigate('/');
      }}
    />
  );
}
