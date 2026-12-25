FROM node:22-bookworm-slim AS builder

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ curl unzip ca-certificates && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/tsconfig.json ./server/
COPY web/package.json web/tsconfig.json web/vite.config.ts web/index.html ./web/

RUN npm ci --include=dev

COPY server/src ./server/src
COPY web/src ./web/src

RUN npm run typecheck && npm run build && npm prune --omit=dev

ARG FIGCRAFT_VERSION=0.21.0
ARG TARGETARCH=amd64
RUN set -eu; \
    ARCH_NAME="x86_64"; \
    if [ "$TARGETARCH" = "arm64" ]; then ARCH_NAME="aarch64"; fi; \
    curl -fsSL -o /tmp/figcraft-web.zip "https://github.com/storytold/figcraft/releases/download/v${FIGCRAFT_VERSION}/figcraft-web-${FIGCRAFT_VERSION}.zip"; \
    curl -fsSL -o /tmp/figcraft-server.tar.gz "https://github.com/storytold/figcraft/releases/download/v${FIGCRAFT_VERSION}/figcraft-server-${FIGCRAFT_VERSION}-linux-${ARCH_NAME}.tar.gz"; \
    curl -fsSL -o /tmp/figcraft-cli.tar.gz "https://github.com/storytold/figcraft/releases/download/v${FIGCRAFT_VERSION}/figcraft-${FIGCRAFT_VERSION}-linux-${ARCH_NAME}.tar.gz"; \
    unzip -q /tmp/figcraft-web.zip -d /tmp/fc-web; \
    mv "/tmp/fc-web/figcraft-web-${FIGCRAFT_VERSION}" /app/figcraft-web; \
    mkdir -p /tmp/fc-srv /tmp/fc-cli; \
    tar -xzf /tmp/figcraft-server.tar.gz -C /tmp/fc-srv; \
    install -m 0755 "/tmp/fc-srv/figcraft-server-${FIGCRAFT_VERSION}-linux-${ARCH_NAME}/figcraft-server" /usr/local/bin/figcraft-server; \
    tar -xzf /tmp/figcraft-cli.tar.gz -C /tmp/fc-cli "figcraft-${FIGCRAFT_VERSION}-linux-${ARCH_NAME}/bin/figcraft-cli"; \
    install -m 0755 "/tmp/fc-cli/figcraft-${FIGCRAFT_VERSION}-linux-${ARCH_NAME}/bin/figcraft-cli" /usr/local/bin/figcraft-cli; \
    rm -rf /tmp/figcraft-web.zip /tmp/figcraft-server.tar.gz /tmp/figcraft-cli.tar.gz /tmp/fc-web /tmp/fc-srv /tmp/fc-cli

FROM node:22-bookworm-slim AS runtime

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PORT=3000 \
    HUB_DB_PATH=/data/hub.db \
    FIGCRAFT_SERVER_BIN=/usr/local/bin/figcraft-server \
    FIGCRAFT_CLI_BIN=/usr/local/bin/figcraft-cli \
    FIGCRAFT_SERVER_DATA=/data/figcraft \
    FIGCRAFT_SERVER_INTERNAL_URL=http://127.0.0.1:47900 \
    FIGCRAFT_WEB_DIR=/app/figcraft-web

COPY --from=builder /usr/local/bin/figcraft-server /usr/local/bin/figcraft-server
COPY --from=builder /usr/local/bin/figcraft-cli /usr/local/bin/figcraft-cli
COPY --from=builder /app/figcraft-web /app/figcraft-web
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/server/package.json ./server/
COPY --from=builder /app/web/package.json ./web/
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data/figcraft

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD /usr/local/bin/figcraft-server --listen 127.0.0.1:47900 healthcheck && node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
