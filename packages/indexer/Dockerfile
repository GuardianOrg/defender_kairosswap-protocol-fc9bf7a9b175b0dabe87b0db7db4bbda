FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*

# Download AWS RDS CA bundle for verified SSL connections
RUN curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  -o /usr/local/share/ca-certificates/rds-global-bundle.crt && \
  update-ca-certificates

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-workspace

COPY . .

EXPOSE 42069

# Container-level health: stays on /health (always 200 once the process is up)
# so ECS doesn't kill the task during a long backfill. The ALB target group
# checks /ready instead, which is what gates traffic for blue/green.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -f http://localhost:42069/health || exit 1

ENTRYPOINT ["/app/scripts/entrypoint.sh"]
