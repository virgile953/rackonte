# syntax=docker/dockerfile:1.7
#
# Build the dashboard and server bundles, then keep only the runtime artifacts
# in the final image. Build stages run on the native builder platform so the
# frontend is compiled once for multi-architecture builds; the runtime stage is
# resolved for each target platform.
ARG BUN_IMAGE=oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json biome.json version.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
COPY config ./config
COPY deploy/scripts/install-rackonte.ps1 ./deploy/scripts/install-rackonte.ps1
RUN bun install --frozen-lockfile
ARG SOURCE_DATE_EPOCH
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}
RUN bun run build

FROM ${BUN_IMAGE} AS runtime
ARG MONITORING_VERSION=0.2.1
ARG MONITORING_REVISION=unknown
ARG MONITORING_CREATED=unknown
ARG MONITORING_SOURCE=https://github.com/virgile953/rackonte
ARG MONITORING_CHANNEL=stable
ARG MONITORING_COMMIT=unknown
ARG OFFICIAL_DISTRIBUTION=false
LABEL org.opencontainers.image.title="Rackonte Server" \
      org.opencontainers.image.version="${MONITORING_VERSION}" \
      org.opencontainers.image.revision="${MONITORING_REVISION}" \
      org.opencontainers.image.created="${MONITORING_CREATED}" \
      org.opencontainers.image.source="${MONITORING_SOURCE}" \
      org.opencontainers.image.channel="${MONITORING_CHANNEL}"
RUN addgroup -S -g 10001 monitoring \
 && adduser -S -D -H -u 10001 -G monitoring -h /var/lib/monitoring monitoring \
 && mkdir -p /var/lib/monitoring/artifact-cache /var/lib/monitoring/backups /opt/monitoring/artifacts/agent /app \
 && chown -R monitoring:monitoring /var/lib/monitoring /opt/monitoring
WORKDIR /app
ENV NODE_ENV=production \
    APP_PORT=3000 \
    AGENT_PORT=3001 \
    DATA_DIR=/var/lib/monitoring \
    DATABASE_PATH=/var/lib/monitoring/monitoring.sqlite \
    BACKUP_DIR=/var/lib/monitoring/backups \
    ARTIFACT_CACHE_DIR=/var/lib/monitoring/artifact-cache \
    STATIC_DIR=/app/apps/web/dist \
    AGENT_ARTIFACTS_DIR=/opt/monitoring/artifacts/agent
COPY --from=build --chown=monitoring:monitoring /app/package.json ./package.json
COPY --from=build --chown=monitoring:monitoring /app/version.json ./version.json
COPY --from=build --chown=monitoring:monitoring /app/apps/server/dist ./apps/server/dist
COPY --from=build --chown=monitoring:monitoring /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=monitoring:monitoring /app/packages/database/migrations ./packages/database/migrations
COPY --from=build --chown=monitoring:monitoring /app/config/official-release-keys.json ./official-distribution.json
COPY --from=build --chown=monitoring:monitoring /app/deploy/scripts/install-rackonte.ps1 /app/deploy/scripts/install-rackonte.ps1
RUN bun -e 'await Bun.write("/app/RELEASE.json", JSON.stringify({schemaVersion:1,component:"server",version:process.env.MONITORING_VERSION,channel:process.env.MONITORING_CHANNEL,architecture:"multi",platform:"linux",commit:process.env.MONITORING_COMMIT,buildTimestamp:process.env.MONITORING_CREATED,runtime:"bun",official:process.env.OFFICIAL_DISTRIBUTION==="true",distribution:"rackonte-official"},null,2))'

# Persistent state (SQLite, backups, verified artifact cache) lives under
# /var/lib/monitoring. Operator-supplied artifacts may be mounted read-only at
# /opt/monitoring/artifacts/agent.
VOLUME ["/var/lib/monitoring"]
USER monitoring
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:3000/api/v1/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "apps/server/dist/index.js"]
