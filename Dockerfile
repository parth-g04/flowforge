# One image for api / worker / fake-hrms (the compose `command` picks the app).
# TypeScript runs through tsx; there is no separate build step for the backend.
FROM node:20-alpine
RUN corepack enable && corepack prepare pnpm@9.15.2 --activate
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml* ./
COPY packages/dsl/package.json packages/dsl/
COPY packages/engine/package.json packages/engine/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/fake-hrms/package.json apps/fake-hrms/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile=false
COPY . .
ENV NODE_ENV=production
USER node
