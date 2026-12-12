# Multi-stage image for gateway, ingester, query and admin.
FROM oven/bun:1.4-alpine AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
COPY apps apps
COPY packages packages
COPY contract contract
RUN bun install --frozen-lockfile

FROM base AS production-deps
COPY package.json bun.lock ./
COPY apps apps
COPY packages packages
COPY contract contract
RUN bun install --frozen-lockfile --production

FROM base AS runtime
COPY --from=production-deps --chown=bun:bun /app .
ENV NODE_ENV=production
USER bun
CMD ["bun", "apps/gateway/src/main.ts"]
