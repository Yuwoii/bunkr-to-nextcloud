# syntax=docker/dockerfile:1
# bunkr-to-nextcloud Discord bot: compile TypeScript in a build stage, run plain JS as a non-root user.

FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
RUN apk add --no-cache tini
ENV NODE_ENV=production
WORKDIR /app
# The base image's "node" user is uid/gid 1000. /app/state holds replied.json (mount a volume over it).
RUN mkdir -p /app/state && chown 1000:1000 /app/state
COPY --from=build --chown=0:0 /src/package.json ./
COPY --from=build --chown=0:0 /src/node_modules ./node_modules
COPY --from=build --chown=0:0 /src/dist ./dist
USER 1000:1000
VOLUME ["/app/state"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
