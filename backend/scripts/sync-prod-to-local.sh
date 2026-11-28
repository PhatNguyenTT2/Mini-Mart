#!/usr/bin/env bash
# Copy the public schema of every production database into the local Postgres
# (docker-compose.local.yml). Production is only read (pg_dump). Local databases are recreated.
#
#   PROD_ENV=backend/.env DUMP_DIR=../db-dumps bash backend/scripts/sync-prod-to-local.sh
#
# Data of large benchmark-only tables is skipped (schema kept); set KEEP_ALL=1 to copy everything.
set -euo pipefail

PROD_ENV=${PROD_ENV:-.env}
DUMP_DIR=${DUMP_DIR:-../db-dumps}
LOCAL_CONTAINER=${LOCAL_CONTAINER:-minimart-data-postgres-1}
SKIP_DATA=${SKIP_DATA:-ml_interaction_event_v1}
mkdir -p "$DUMP_DIR"
DUMP_DIR=$(cd "$DUMP_DIR" && pwd -W 2>/dev/null || pwd)

declare -A TARGET=(
  [DATABASE_URL]=minimart_central
  [CATALOG_DATABASE_URL]=minimart_catalog
  [ORDER_DATABASE_URL]=order_db
  [CHATBOT_DATABASE_URL]=chatbot_db
  [AUTH_DATABASE_URL]=auth_db
  [PAYMENT_DATABASE_URL]=payment_db
  [INVENTORY_DATABASE_URL]=inventory_db
  [SUPPLIER_DATABASE_URL]=supplier_db
)

value() { grep -E "^$1=" "$PROD_ENV" | head -1 | cut -d= -f2- | tr -d "\"'\r"; }

for key in "${!TARGET[@]}"; do
  db=${TARGET[$key]}
  src=$(value "$key")
  [ -n "$src" ] || { echo "skip $key (not set)"; continue; }
  exclude=()
  if [ -z "${KEEP_ALL:-}" ]; then
    for table in $SKIP_DATA; do exclude+=(--exclude-table-data="public.$table"); done
  fi
  echo "== $key -> $db"
  MSYS_NO_PATHCONV=1 docker run --rm -e SRC="$src" -v "$DUMP_DIR:/dump" postgres:17 \
    sh -c 'pg_dump "$SRC" --format=custom --schema=public --no-owner --no-privileges '"${exclude[*]:-}"' -f /dump/'"$db"'.dump'
  MSYS_NO_PATHCONV=1 docker exec "$LOCAL_CONTAINER" sh -c \
    "dropdb -U minimart --if-exists $db && createdb -U minimart $db"
  MSYS_NO_PATHCONV=1 docker exec "$LOCAL_CONTAINER" psql -U minimart -d "$db" -qc \
    'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS "uuid-ossp";'
  docker cp "$DUMP_DIR/$db.dump" "$LOCAL_CONTAINER:/tmp/$db.dump" >/dev/null
  MSYS_NO_PATHCONV=1 docker exec "$LOCAL_CONTAINER" sh -c \
    "pg_restore -U minimart -d $db --no-owner --no-privileges /tmp/$db.dump 2>&1; rm /tmp/$db.dump"     | grep -E '^pg_restore: error' | grep -v 'schema "public" already exists' || true
done
echo "done; dumps in $DUMP_DIR"
