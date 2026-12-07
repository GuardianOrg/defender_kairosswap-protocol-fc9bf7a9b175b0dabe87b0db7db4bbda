# The order book market maker (src/main.ts) on Fargate. Built from the repo root, where the pnpm workspace's
# lockfile lives: docker build -f packages/orderbook-maker/Dockerfile . (deploy.sh does this).
# Dockerfile.dockerignore allowlists what goes in: this package's source and the books' deployment records.
FROM node:22-slim AS build
ENV HUSKY=0 CI=true
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/orderbook-maker/package.json packages/orderbook-maker/
RUN pnpm install --frozen-lockfile --filter @kairosswap/orderbook-maker --ignore-scripts
COPY packages/orderbook-maker packages/orderbook-maker
RUN pnpm --filter @kairosswap/orderbook-maker build

FROM node:22-slim
ENV HUSKY=0 CI=true NODE_ENV=production
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/orderbook-maker/package.json packages/orderbook-maker/
RUN pnpm install --frozen-lockfile --filter @kairosswap/orderbook-maker --prod --ignore-scripts && pnpm store prune
COPY --from=build /app/packages/orderbook-maker/dist packages/orderbook-maker/dist
# main.ts reads the books' addresses and ABIs from here (ORDERBOOK_MAKER_DEPLOYMENTS).
COPY packages/hardhat/deployments/base/ packages/hardhat/deployments/base/
RUN mkdir -p packages/orderbook-maker/fills && chown node:node packages/orderbook-maker/fills
USER node
WORKDIR /app/packages/orderbook-maker
CMD ["node", "dist/main.js"]
