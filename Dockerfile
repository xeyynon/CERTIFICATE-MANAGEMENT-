# One image for every ROLE (all | web | worker | verify) and for migrations.
# Pinned to the newest node:24 alpine tag on Docker Hub (2026-12-09); local dev uses 24.24.0 (.node-version). Bump when 24.24.0-alpine is published.
FROM node:24.23.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY server server
COPY web web
RUN npm run build -w server && npm run build -w web && npm run build:static-verify -w web

FROM node:24.23.0-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w server && npm cache clean --force
COPY --from=build /app/server/dist server/dist
COPY server/migrations server/migrations
COPY server/assets server/assets
COPY --from=build /app/web/dist web/dist
COPY --from=build /app/web/static-verify/dist web/static-verify/dist
# Signing keys and uploads live on the /data volume; the app runs as the unprivileged node user.
RUN mkdir -p /data/keys /data/storage /data/static && chown -R node:node /data && chmod 700 /data/keys
USER node
EXPOSE 4100
CMD ["node", "server/dist/main.js"]
