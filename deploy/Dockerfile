FROM node:22-bookworm-slim AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/core/package.json packages/core/

FROM workspace AS build
RUN pnpm --filter unreel --filter @unreel/api... install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps/api/ apps/api/
COPY packages/core/ packages/core/
RUN pnpm --filter @unreel/api... build

FROM workspace AS dependencies
RUN pnpm --filter @unreel/api... install --prod --frozen-lockfile

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app /app
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/api/migrations apps/api/migrations
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/core/assets packages/core/assets
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+ (process.env.PORT || 3000) + '/health').then(r => { if (!r.ok) process.exitCode=1 }).catch(() => { process.exitCode=1 })"]
CMD ["sh", "-c", "node apps/api/dist/migrate.js && exec node apps/api/dist/server.js"]
