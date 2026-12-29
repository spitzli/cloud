#!/usr/bin/env bash
# Two disposable PostgreSQL instances with synthetic credentials and rows.
set -euo pipefail
umask 077

cd "$(dirname "$0")/.."
server="${1:-target/debug/server}"
work="$(mktemp -d)"
source="cloud-plugin-backup-${work##*.}"
target="cloud-plugin-restore-${work##*.}"
trap 'docker rm -f "$source" "$target" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

export POSTGRES_PASSWORD
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
start_postgres() {
    local container="$1" user="$2"
    docker run --detach --rm --pull=never --name "$container" -p 127.0.0.1::5432 \
        -e POSTGRES_PASSWORD -e "POSTGRES_USER=$user" postgres:19.0 >/dev/null
    for attempt in {1..60}; do
        if docker exec "$container" pg_isready -q -h 127.0.0.1 -U "$user" -d postgres; then
            return
        fi
        sleep 0.25
    done
    echo "PostgreSQL fixture did not become ready" >&2
    return 1
}

write_dsn() {
    local address
    address="$(docker port "$1" 5432/tcp)"
    printf 'postgresql://%s:%s@%s/cloud_plugin_schemas' "$2" "$POSTGRES_PASSWORD" "$address" > "$work/admin.dsn"
}

provision() {
    "$server" --config "$work/cloud.yml" plugin-database sync > "$work/installations.json"
}

dsn_file() {
    jq -er --arg installation "$1" --arg field "$2" \
        '.[] | select(.installation == $installation) | .[$field]' "$work/installations.json"
}

query() {
    psql --no-password -XqAt -v ON_ERROR_STOP=1 --dbname "$(cat "$1")" -c "$2"
}

start_postgres "$source" postgres
write_dsn "$source" postgres
cat > "$work/cloud.yml" <<'YAML'
plugin_database:
  admin_dsn_file: admin.dsn
  credentials_directory: credentials
  installations:
    example.report.v1:
      jobs: true
    example.neighbor.v1:
      jobs: false
YAML
provision
original_runtime="$(cat "$(dsn_file example.report.v1 runtime_dsn_file)")"
query "$(dsn_file example.report.v1 migration_dsn_file)" 'CREATE TABLE reports (id int PRIMARY KEY)'
query "$(dsn_file example.report.v1 runtime_dsn_file)" 'INSERT INTO reports VALUES (42)'

age-keygen -o "$work/recovery.key" 2>/dev/null
recipient="$(age-keygen -y "$work/recovery.key")"
docker exec "$source" pg_dumpall -U postgres --globals-only \
    | age -r "$recipient" -o "$work/roles.sql.age"
docker exec "$source" pg_dump -U postgres -Fc cloud_plugin_schemas \
    | age -r "$recipient" -o "$work/plugins.pgdump.age"
tar -C "$work" -cf - credentials | age -r "$recipient" -o "$work/credentials.tar.age"

start_postgres "$target" recovery_admin
age -d -i "$work/recovery.key" "$work/roles.sql.age" \
    | docker exec -i "$target" psql -Xq -v ON_ERROR_STOP=1 -U recovery_admin -d postgres
age -d -i "$work/recovery.key" "$work/plugins.pgdump.age" \
    | docker exec -i "$target" pg_restore --exit-on-error --create -U recovery_admin -d postgres
mv "$work/credentials" "$work/source-credentials"
age -d -i "$work/recovery.key" "$work/credentials.tar.age" | tar -C "$work" -xf -
write_dsn "$target" recovery_admin
provision

restored_runtime="$(dsn_file example.report.v1 runtime_dsn_file)"
restored_dsn="$(cat "$restored_runtime")"
[[ "${original_runtime%@*}" = "${restored_dsn%@*}" && "$original_runtime" != "$restored_dsn" ]]
[[ "$(query "$restored_runtime" 'SELECT id FROM reports')" = 42 ]]
[[ "$(query "$restored_runtime" "SELECT to_regclass('spitzli_plugin_jobs') IS NOT NULL")" = t ]]
schema="$(jq -er '.[] | select(.installation == "example.report.v1") | .schema' "$work/installations.json")"
[[ "$(query "$(dsn_file example.neighbor.v1 runtime_dsn_file)" \
    "SELECT has_schema_privilege('$schema', 'USAGE')")" = f ]]
[[ "$(query "$restored_runtime" "SELECT has_schema_privilege('$schema', 'CREATE')")" = f ]]
printf '%s\n' 'Encrypted plugin database, roles and credential state restored on a fresh instance. Data, jobs, credentials and schema isolation passed.'
