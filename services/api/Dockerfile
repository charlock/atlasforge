# Build context is the repo root (see deploy/docker-compose.yml) so the
# offline-tool CLIs from pipeline/ ship inside the API image:
#   docker build -f services/api/Dockerfile .
FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app

# python3 for the offline tools (工具1 offline_map.py estimate/fetch/
# package/verify, 工具2 texture_tool.py tiling). Both CLIs are stdlib
# only. No JDK/Planetiler in this image on purpose: real tile cutting
# runs on the build machine; an in-container build step fails honestly
# with MISSING_TOOL instead of pretending (docs/OFFLINE-TOOLS.md).
RUN apk add --no-cache python3

# Install production dependencies first for layer caching.
COPY services/api/package.json services/api/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; \
    else npm install --omit=dev --no-audit --no-fund; fi \
    && npm cache clean --force

COPY services/api/src ./src
COPY services/api/migrations ./migrations
COPY pipeline/offline_map.py pipeline/texture_tool.py \
     pipeline/make_manifest.py pipeline/verify_pmtiles.py \
     pipeline/pmtiles_codec.py ./pipeline/

# Source files may arrive 0660 from the build machine; the node user
# must be able to read them regardless of checkout permissions.
RUN chmod -R a+rX /app

USER node
EXPOSE 3000

# Liveness only: dependency degradation is reported by /health and
# /health/ready, it should not restart-loop the container.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "src/server.mjs"]
