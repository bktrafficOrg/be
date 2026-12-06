FROM node:24-bookworm-slim AS base

WORKDIR /app

FROM base AS frontend-build

COPY bktraffic-fe/package.json bktraffic-fe/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY bktraffic-fe/index.html bktraffic-fe/vite.config.ts bktraffic-fe/tsconfig*.json ./
COPY bktraffic-fe/src ./src
COPY bktraffic-fe/public ./public

RUN npm run build

FROM base AS backend-build

COPY bktraffic-service/package.json bktraffic-service/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY bktraffic-service/nest-cli.json bktraffic-service/tsconfig.json bktraffic-service/tsconfig.build.json ./
COPY bktraffic-service/src ./src
RUN --mount=type=cache,target=/root/.npm npm run build && npm prune --omit=dev

FROM base AS runtime

ENV NODE_ENV=production

COPY --from=backend-build /app/package.json ./package.json
COPY --from=backend-build /app/node_modules ./node_modules
COPY --from=backend-build /app/dist ./dist
COPY --from=frontend-build /app/dist ./public

USER node
EXPOSE 3000

CMD ["node", "dist/main.js"]
