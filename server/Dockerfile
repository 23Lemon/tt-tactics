# syntax=docker/dockerfile:1.7
# Build from repository root so server/src/contracts.mjs can import shared lib/table-tennis/*.mjs:
#   docker build -f server/Dockerfile \
#     --build-arg APP_VERSION=v0.9.0 \
#     --build-arg GIT_SHA=$(git rev-parse --short=12 HEAD) \
#     -t tt-tactics-server:v0.9.0 .

FROM node:22-bookworm-slim AS deps
WORKDIR /app/server

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runtime
WORKDIR /app/server

ARG APP_UID=1000
ARG APP_GID=1000
ARG APP_VERSION=dev
ARG GIT_SHA=unknown
ARG BUILD_DATE=unknown

LABEL org.opencontainers.image.title="tt-tactics-server" \
      org.opencontainers.image.description="Independent self-hosted backend for TT-Tactics (loopback-only, non-root)" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.created="${BUILD_DATE}"

# Fail closed if root UID/GID is requested; align non-root runtime user permissions with host /srv/tt-tactics/data.
RUN test "${APP_UID}" -ne 0 && test "${APP_GID}" -ne 0 \
  && if [ "$(id -g node)" != "${APP_GID}" ]; then groupmod -g "${APP_GID}" node; fi \
  && if [ "$(id -u node)" != "${APP_UID}" ]; then usermod -u "${APP_UID}" -g "${APP_GID}" node; fi \
  && mkdir -p /app/lib/table-tennis /app/lib/auth /app/server/data /srv/tt-tactics/data /srv/tt-tactics/backups /srv/tt-tactics/backup-status \
  && chown -R node:node /app /srv/tt-tactics \
  && chmod 0750 /srv/tt-tactics /srv/tt-tactics/data /srv/tt-tactics/backups /srv/tt-tactics/backup-status

# Copy production dependencies, shared pure-ESM table-tennis validation engine, and server code.
COPY --from=deps --chown=node:node /app/server/node_modules ./node_modules
COPY --chown=node:node server/package.json server/package-lock.json ./
COPY --chown=node:node server/drizzle ./drizzle
COPY --chown=node:node server/src ./src
COPY --chown=node:node server/scripts ./scripts
COPY --chown=node:node lib/auth/username.mjs /app/lib/auth/username.mjs
COPY --chown=node:node lib/table-tennis/catalog.mjs /app/lib/table-tennis/catalog.mjs
COPY --chown=node:node lib/table-tennis/contact-windows.mjs /app/lib/table-tennis/contact-windows.mjs
COPY --chown=node:node lib/table-tennis/in-play-decision.mjs /app/lib/table-tennis/in-play-decision.mjs
COPY --chown=node:node lib/table-tennis/line-quality.mjs /app/lib/table-tennis/line-quality.mjs
COPY --chown=node:node lib/table-tennis/opponent-prediction.mjs /app/lib/table-tennis/opponent-prediction.mjs
COPY --chown=node:node lib/table-tennis/physics.mjs /app/lib/table-tennis/physics.mjs
COPY --chown=node:node lib/table-tennis/positioning.mjs /app/lib/table-tennis/positioning.mjs
COPY --chown=node:node lib/table-tennis/preferences.mjs /app/lib/table-tennis/preferences.mjs
COPY --chown=node:node lib/table-tennis/recommendation.mjs /app/lib/table-tennis/recommendation.mjs
COPY --chown=node:node lib/table-tennis/repertoire.mjs /app/lib/table-tennis/repertoire.mjs
COPY --chown=node:node lib/table-tennis/round-review.mjs /app/lib/table-tennis/round-review.mjs
COPY --chown=node:node lib/table-tennis/routine-card.mjs /app/lib/table-tennis/routine-card.mjs
COPY --chown=node:node lib/table-tennis/routine-point-estimate.mjs /app/lib/table-tennis/routine-point-estimate.mjs
COPY --chown=node:node lib/table-tennis/rubbers.mjs /app/lib/table-tennis/rubbers.mjs
COPY --chown=node:node lib/table-tennis/sharing.mjs /app/lib/table-tennis/sharing.mjs
COPY --chown=node:node lib/table-tennis/tactics.mjs /app/lib/table-tennis/tactics.mjs
COPY --chown=node:node lib/table-tennis/trajectory.mjs /app/lib/table-tennis/trajectory.mjs

# Loopback-only, fail-closed default (never bind 0.0.0.0; production requires explicit opt-in via host env_file).
# Status file lives in a separate read-only directory mount (/srv/tt-tactics/backup-status)
# independent from the backup volume (/srv/tt-tactics/backups) so backup-volume EACCES/ENOSPC
# cannot prevent writing status="failed".
ENV HOST=127.0.0.1 \
    PORT=3001 \
    APP_RUNTIME_MODE=development \
    ENABLE_PRODUCTION_RUNTIME=false \
    APP_VERSION="${APP_VERSION}" \
    DB_PATH=/srv/tt-tactics/data/tt-tactics.sqlite \
    REVOCATION_LEDGER_PATH=/srv/tt-tactics/data/revocation-ledger.sqlite \
    BACKUP_DIR=/srv/tt-tactics/backups \
    BACKUP_STATUS_PATH=/srv/tt-tactics/backup-status/backup-status.json

USER node
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health', { signal: AbortSignal.timeout(4000) }).then(async (r) => { if (!r.ok) process.exit(1); const j = await r.json().catch(() => null); process.exit(j && j.status === 'ok' ? 0 : 1); }).catch(() => process.exit(1))"

CMD ["node", "src/index.mjs"]
