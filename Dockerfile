# One image per service, selected with --target (api, worker or web).
#   docker build --target api    -t tallyback-api .
#   docker build --target worker -t tallyback-worker .
#   docker build --target web    -t tallyback-web --build-arg API_ORIGIN=http://api:4000 .
# Contracts are not built here: the API and worker read the committed ABI and a deployment manifest.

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
ARG API_ORIGIN=http://localhost:4000
ARG NEXT_PUBLIC_SITE_URL=http://localhost:3000
ARG NEXT_PUBLIC_BASE_RPC_URL=https://sepolia.base.org
ARG NEXT_PUBLIC_UNICHAIN_RPC_URL=https://sepolia.unichain.org
ARG NEXT_PUBLIC_LASNA_RPC_URL=https://lasna-rpc.rnk.dev/
ARG NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=
ENV API_ORIGIN=$API_ORIGIN NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_BASE_RPC_URL=$NEXT_PUBLIC_BASE_RPC_URL \
    NEXT_PUBLIC_UNICHAIN_RPC_URL=$NEXT_PUBLIC_UNICHAIN_RPC_URL \
    NEXT_PUBLIC_LASNA_RPC_URL=$NEXT_PUBLIC_LASNA_RPC_URL \
    NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=$NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID
RUN pnpm --filter @tallyback/web run build

FROM base AS api
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
EXPOSE 4000
CMD ["node", "apps/api/dist/index.js"]

FROM base AS worker
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
CMD ["node", "apps/worker/dist/index.js"]

FROM base AS web
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
EXPOSE 3000
WORKDIR /app/apps/web
CMD ["pnpm", "exec", "next", "start", "-p", "3000"]
