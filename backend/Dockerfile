# Agent Escrow backend — indexer, REST API and webhook service.
# Build:  docker build -t agent-escrow-backend backend/
# Run:    docker run --rm -p 127.0.0.1:8787:8787 \
#           -e WEBHOOK_API_KEY=change-me-16-chars-min \
#           -v agent-escrow-data:/app/data agent-escrow-backend
# The service binds 0.0.0.0 inside the container, so a
# WEBHOOK_API_KEY is required (see src/config.js secure defaults).
FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/app/data/agent-escrow.db

WORKDIR /app

# Dependencies first for layer caching; production install only.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY src ./src

# SQLite state lives on a volume; run unprivileged.
RUN mkdir -p /app/data && chown -R node:node /app
VOLUME ["/app/data"]
USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/health || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
