# API and worker image for Railway. The web app is hosted on Vercel, so it is not built here.
# Each Railway service sets RAILWAY_DOCKERFILE_PATH=deploy/railway.Dockerfile and SERVICE=api, worker or keeper (keeper also needs KEEPER_PRIVATE_KEY).
# The API applies database migrations before it starts (they are idempotent), so no separate job is needed.
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/database/package.json packages/database/
COPY packages/sdk/package.json packages/sdk/
COPY packages/devnet/package.json packages/devnet/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm --filter @tallyback/api run build && pnpm --filter @tallyback/worker run build

FROM build AS runtime
ENV NODE_ENV=production SERVICE=api
RUN chown -R node:node /app/evidence
USER node
EXPOSE 4000
CMD ["sh", "-c", "if [ \"$SERVICE\" = api ]; then pnpm --filter @tallyback/database run migrate && exec node apps/api/dist/index.js; elif [ \"$SERVICE\" = keeper ]; then exec node apps/worker/dist/keeper-main.js; else exec node apps/worker/dist/index.js; fi"]
