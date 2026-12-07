#!/bin/sh
# Indexer container entrypoint.
#
# Validates schema env vars before exec'ing ponder, so a misconfigured task
# definition can't accidentally write to or stomp on the wrong schema.
#
# Ponder also fails closed when DATABASE_SCHEMA is unset (build-time error),
# but we add stricter checks here to:
#   - reject empty / whitespace values
#   - enforce a strict naming convention (deploy_<8 hex>)
#   - reject reserved / dangerous names (public, ponder_sync)
#   - require views schema is set and differs from the deploy schema

set -eu

fail() {
  echo "[entrypoint] FATAL: $1" >&2
  exit 1
}

# Required env
[ -n "${DATABASE_SCHEMA:-}" ] || fail "DATABASE_SCHEMA is unset"
[ -n "${DATABASE_VIEWS_SCHEMA:-}" ] || fail "DATABASE_VIEWS_SCHEMA is unset"
[ -n "${DATABASE_URL:-}" ] || fail "DATABASE_URL is unset"

# Strict naming: deploy_<8 lowercase hex>. This matches what CI generates from
# the commit SHA. Any other value is rejected.
case "$DATABASE_SCHEMA" in
  deploy_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *) fail "DATABASE_SCHEMA='$DATABASE_SCHEMA' does not match deploy_<8 hex chars>" ;;
esac

# Views schema: lowercase letters/digits/underscore, 1-45 chars, not reserved.
case "$DATABASE_VIEWS_SCHEMA" in
  ""|*[!a-z0-9_]*) fail "DATABASE_VIEWS_SCHEMA='$DATABASE_VIEWS_SCHEMA' must be [a-z0-9_]+" ;;
esac
if [ "${#DATABASE_VIEWS_SCHEMA}" -gt 45 ]; then
  fail "DATABASE_VIEWS_SCHEMA exceeds 45-char limit"
fi

# Reserved / dangerous names
for reserved in public ponder_sync information_schema pg_catalog pg_toast; do
  [ "$DATABASE_SCHEMA" = "$reserved" ] && fail "DATABASE_SCHEMA cannot be reserved name '$reserved'"
  [ "$DATABASE_VIEWS_SCHEMA" = "$reserved" ] && fail "DATABASE_VIEWS_SCHEMA cannot be reserved name '$reserved'"
done

# Ponder rejects views_schema == schema, but check early for a clearer error.
[ "$DATABASE_SCHEMA" = "$DATABASE_VIEWS_SCHEMA" ] && \
  fail "DATABASE_SCHEMA and DATABASE_VIEWS_SCHEMA must differ"

case "${PONDER_COLOR:-}" in
  ""|blue|green) ;;
  *) fail "PONDER_COLOR='$PONDER_COLOR' must be blue or green" ;;
esac
echo "[entrypoint] schema=$DATABASE_SCHEMA views_schema=$DATABASE_VIEWS_SCHEMA color=${PONDER_COLOR:-unset}"
exec pnpm start
