#!/usr/bin/env bash
# Apply pending schema migrations. This is THE way to migrate: it resolves the connection once
# (PYWAY_DATABASE_* env vars over ./.pyway.conf) and runs pyway with a rendered, private config,
# because pyway 0.3.30 on its own lets the conf file win over env vars AND command-line flags
# (ConfigFile.merge) — so an admin override such as
#   PYWAY_DATABASE_USERNAME=<admin> PYWAY_DATABASE_PASSWORD=… ./migrate.sh
# actually takes effect. Code-side data steps a migration cannot express in SQL are separate
# commands a migration's guard points you at (today: V10's referral_id check → `pnpm --filter
# @se-2/api backfill:referral-ids`, only ever needed when upgrading from V8 in one go).
#
# Idempotent: pyway skips applied files. Set DB_SSL=false for a local MySQL without TLS.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# Value for a pyway setting: env override first, then .pyway.conf. The conf is YAML and pyway
# reads it with PyYAML, so it is read here with PyYAML too — first from pyway's own interpreter
# (a pipx venv ships its dependencies next to the binary), else the system python3 — so both
# steps decode quotes, escapes and comments identically. No hand-rolled parsing.
PYWAY_BIN="$(command -v pyway || true)"
if [[ -z "$PYWAY_BIN" ]]; then
  echo "migrate.sh: pyway is not installed (pipx install pyway)" >&2
  exit 1
fi
YAML_PY=""
for candidate in "$(dirname "$(readlink -f "$PYWAY_BIN")")/python" python3; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import yaml' >/dev/null 2>&1; then
    YAML_PY="$candidate"
    break
  fi
done
if [[ -z "$YAML_PY" ]]; then
  echo "migrate.sh: no python with PyYAML found (pyway's own venv should have it)" >&2
  exit 1
fi

conf_value() {
  local key="$1" env_name="$2" value
  value="${!env_name:-}"
  if [[ -z "$value" && -f .pyway.conf ]]; then
    value="$("$YAML_PY" - "$key" <<'PY'
import sys, yaml
with open(".pyway.conf") as f:
    conf = yaml.safe_load(f) or {}
value = conf.get(sys.argv[1])
sys.stdout.write("" if value is None else str(value))
PY
)"
  fi
  printf '%s' "$value"
}

DATABASE_HOST="$(conf_value database_host PYWAY_DATABASE_HOST)"
DATABASE_PORT="$(conf_value database_port PYWAY_DATABASE_PORT)"
DATABASE_USER="$(conf_value database_username PYWAY_DATABASE_USERNAME)"
DATABASE_PASS="$(conf_value database_password PYWAY_DATABASE_PASSWORD)"
DATABASE_DB="$(conf_value database_name PYWAY_DATABASE_NAME)"
DATABASE_PORT="${DATABASE_PORT:-3306}"
for pair in "database_host:$DATABASE_HOST" "database_username:$DATABASE_USER" \
            "database_password:$DATABASE_PASS" "database_name:$DATABASE_DB"; do
  if [[ -z "${pair#*:}" ]]; then
    echo "migrate.sh: ${pair%%:*} is not set (fill .pyway.conf or export PYWAY_DATABASE_*)" >&2
    exit 1
  fi
done
if ! [[ "$DATABASE_PORT" =~ ^[0-9]+$ ]]; then
  echo "migrate.sh: database_port must be a number, got '$DATABASE_PORT'" >&2
  exit 1
fi

# One resolved config for pyway (private file, removed on exit). The non-connection keys keep
# their conf values, or pyway's own defaults when the conf has none.
RESOLVED_CONF="$(umask 077 && mktemp "${TMPDIR:-/tmp}/pyway.resolved.XXXXXX")"
trap 'rm -f "$RESOLVED_CONF"' EXIT
yaml_quote() { "$YAML_PY" -c 'import sys, yaml; sys.stdout.write(yaml.safe_dump(sys.argv[1], default_style="\"").strip())' "$1"; }
{
  mig_dir="$(conf_value database_migration_dir PYWAY_DATABASE_MIGRATION_DIR)"
  table="$(conf_value database_table PYWAY_TABLE)"
  echo "database_migration_dir: $(yaml_quote "${mig_dir:-migrations}")"
  echo "database_table: $(yaml_quote "${table:-pyway}")"
  echo "database_type: $(yaml_quote "$(conf_value database_type PYWAY_TYPE)")"
  collation="$(conf_value database_collation PYWAY_DATABASE_COLLATION)"
  [[ -n "$collation" ]] && echo "database_collation: $(yaml_quote "$collation")"
  echo "database_host: $(yaml_quote "$DATABASE_HOST")"
  echo "database_port: $DATABASE_PORT"
  echo "database_name: $(yaml_quote "$DATABASE_DB")"
  echo "database_username: $(yaml_quote "$DATABASE_USER")"
  echo "database_password: $(yaml_quote "$DATABASE_PASS")"
} > "$RESOLVED_CONF"

echo "== pyway migrate (as $DATABASE_USER@$DATABASE_HOST:$DATABASE_PORT/$DATABASE_DB)"
pyway -c "$RESOLVED_CONF" migrate

echo "== pyway info"
pyway -c "$RESOLVED_CONF" info
