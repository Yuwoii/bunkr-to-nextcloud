# bunkr-to-nextcloud worker: Node built-ins only, no npm install.
# Runs as uid/gid 33 (www-data in the official Nextcloud image) so downloads are owned by Nextcloud natively.
# Override with `user:` in compose if your Nextcloud data directory belongs to another uid.
FROM node:22-alpine

RUN apk add --no-cache tini

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
COPY src/ ./src/

USER 33:33
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.mjs"]
