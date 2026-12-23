export interface HubConfig {
  port: number;
  nodeEnv: string;
  publicUrl: string;
  wsPublicUrl: string;
  dbPath: string;
  figcraftServerBin: string;
  figcraftServerData: string;
  figcraftServerInternalUrl: string;
  figcraftWebDir: string;
  inviteOnly: boolean;
  sessionTtlDays: number;
  linkTtlHours: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const publicUrl = (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const wsProto = publicUrl.startsWith('https://') ? 'wss://' : 'ws://';
  const hostPart = publicUrl.replace(/^https?:\/\//, '');
  const wsPublicUrl = (env.WS_PUBLIC_URL || `${wsProto}${hostPart}/ws/`).replace(/\/?$/, '/');

  return {
    port: Number(env.PORT || 3000),
    nodeEnv: env.NODE_ENV || 'development',
    publicUrl,
    wsPublicUrl,
    dbPath: env.HUB_DB_PATH || './data/hub.db',
    figcraftServerBin: env.FIGCRAFT_SERVER_BIN || '/usr/local/bin/figcraft-server',
    figcraftServerData: env.FIGCRAFT_SERVER_DATA || './data/figcraft',
    figcraftServerInternalUrl: (env.FIGCRAFT_SERVER_INTERNAL_URL || 'http://127.0.0.1:47900').replace(/\/+$/, ''),
    figcraftWebDir: env.FIGCRAFT_WEB_DIR || '/app/figcraft-web',
    inviteOnly: env.INVITE_ONLY === 'true',
    sessionTtlDays: Number(env.SESSION_TTL_DAYS || 14),
    linkTtlHours: Number(env.LINK_TTL_HOURS || 24),
  };
}
