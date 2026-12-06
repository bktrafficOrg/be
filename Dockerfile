FROM node:24-bookworm-slim AS frontend-build

WORKDIR /app

COPY --from=frontend package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY --from=frontend index.html vite.config.ts tsconfig*.json ./
COPY --from=frontend src ./src
COPY --from=frontend public ./public

RUN npm run build

FROM node:24-bookworm-slim AS backend-build

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN --mount=type=cache,target=/root/.npm npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production

COPY --from=backend-build /app/package.json ./package.json
COPY --from=backend-build /app/node_modules ./node_modules
COPY --from=backend-build /app/dist ./dist
COPY --from=frontend-build /app/dist ./public

USER node
EXPOSE 3000

CMD ["node", "dist/main.js"]
