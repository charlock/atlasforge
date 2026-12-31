FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app

# Install production dependencies first for layer caching.
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; \
    else npm install --omit=dev --no-audit --no-fund; fi \
    && npm cache clean --force

COPY src ./src
COPY migrations ./migrations

USER node
EXPOSE 3000

# Liveness only: dependency degradation is reported by /health and
# /health/ready, it should not restart-loop the container.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "src/server.mjs"]
