FROM node:24-bookworm-slim AS base

WORKDIR /app

FROM base AS backend-build

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS runtime

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev
COPY --from=backend-build /app/dist ./dist

USER node
EXPOSE 3000

CMD ["node", "dist/main.js"]
