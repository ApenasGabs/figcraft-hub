export interface HubConfig {
  port: number;
  nodeEnv: string;
  publicUrl: string;
  wsPublicUrl: string;
  dbPath: string;
  figcraftServerBin: string;
  figcraftCliBin: string;
  figcraftServerData: string;
  figcraftServerInternalUrl: string;
  figcraftWebDir: string;
  inviteOnly: boolean;
  sessionTtlDays: number;
  linkTtlHours: number;
  mcpSessionTtlMinutes: number;
  mcpMaxSessions: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid environment variable ${name}: expected positive integer, got "${raw}"`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const publicUrl = (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const wsProto = publicUrl.startsWith('https://') ? 'wss://' : 'ws://';
  const hostPart = publicUrl.replace(/^https?:\/\//, '');
  const wsPublicUrl = (env.WS_PUBLIC_URL || `${wsProto}${hostPart}/ws/`).replace(/\/?$/, '/');

  return {
    port: parsePositiveInt(env.PORT, 3000, 'PORT'),
    nodeEnv: env.NODE_ENV || 'development',
    publicUrl,
    wsPublicUrl,
    dbPath: env.HUB_DB_PATH || './data/hub.db',
    figcraftServerBin: env.FIGCRAFT_SERVER_BIN || '/usr/local/bin/figcraft-server',
    figcraftCliBin: env.FIGCRAFT_CLI_BIN || '/usr/local/bin/figcraft-cli',
    figcraftServerData: env.FIGCRAFT_SERVER_DATA || './data/figcraft',
    figcraftServerInternalUrl: (env.FIGCRAFT_SERVER_INTERNAL_URL || 'http://127.0.0.1:47900').replace(/\/+$/, ''),
    figcraftWebDir: env.FIGCRAFT_WEB_DIR || '/app/figcraft-web',
    inviteOnly: env.INVITE_ONLY === 'true',
    sessionTtlDays: parsePositiveInt(env.SESSION_TTL_DAYS, 14, 'SESSION_TTL_DAYS'),
    linkTtlHours: parsePositiveInt(env.LINK_TTL_HOURS, 24, 'LINK_TTL_HOURS'),
    mcpSessionTtlMinutes: parsePositiveInt(env.MCP_SESSION_TTL_MINUTES, 15, 'MCP_SESSION_TTL_MINUTES'),
    mcpMaxSessions: parsePositiveInt(env.MCP_MAX_SESSIONS, 10, 'MCP_MAX_SESSIONS'),
  };
}
