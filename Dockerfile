# syntax=docker/dockerfile:1
# bunkr-to-nextcloud v2: one container, one process (Discord bot + download + WebDAV upload).

# ---- build: compile TypeScript, then drop dev dependencies -----------------------------------------------------------
FROM node:25-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# ---- runtime ----------------------------------------------------------------------------------------------------------
FROM node:25-alpine
RUN apk add --no-cache tini \
 && mkdir -p /data \
 && chown 1000:1000 /data
ENV NODE_ENV=production \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build --chown=0:0 /app/package.json ./package.json
COPY --from=build --chown=0:0 /app/node_modules ./node_modules
COPY --from=build --chown=0:0 /app/dist ./dist
COPY LICENSE ./LICENSE
LABEL org.opencontainers.image.title="bunkr-to-nextcloud" \
      org.opencontainers.image.description="Paste a Bunkr link in Discord, get the video in your Nextcloud (WebDAV upload)." \
      org.opencontainers.image.source="https://github.com/Yuwoii/bunkr-to-nextcloud" \
      org.opencontainers.image.licenses="MIT"
# uid/gid 1000 = the "node" user of the base image; owns /data.
USER 1000:1000
VOLUME /data
# `node dist/index.js` is the entrypoint (not CMD) so `docker compose run --rm bunkr-to-nextcloud fetch <url>` works:
# no arguments = Discord bot, `fetch <url>` = one-shot CLI.
ENTRYPOINT ["/sbin/tini", "--", "node", "dist/index.js"]
