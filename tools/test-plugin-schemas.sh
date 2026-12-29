#!/usr/bin/env bash
# One disposable cluster. No host port, credentials, or existing database.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
container=
cleanup() {
    if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
    rm -rf "$tmp"
}
trap cleanup EXIT
python3 tools/plugin-schema-check.py "$tmp" "$@"
container=$(docker run --network none --detach --rm -e POSTGRES_HOST_AUTH_METHOD=trust postgres:19.0)
chmod 755 "$tmp"
docker cp "$tmp/." "$container:/input"
docker exec -i -u postgres "$container" bash -seu <<'SQLTEST'
for i in {1..60}; do
    if pg_isready -h 127.0.0.1 -q; then break; fi
    sleep 1
done
pg_isready -h 127.0.0.1
for f in /input/*.sql; do
    echo "Checking $f"
    createdb fixture
    psql -Xq -v ON_ERROR_STOP=1 -d fixture -f "$f" >/dev/null
    pg_dump -d fixture -Fc -f /tmp/test.dump
    createdb restored
    pg_restore --exit-on-error -d restored /tmp/test.dump
    for db in fixture restored; do
        psql -XqAt -v ON_ERROR_STOP=1 -d "$db" -c "SELECT nspname,relname,relkind FROM pg_class
          JOIN pg_namespace ON relnamespace=pg_namespace.oid WHERE nspname !~ '^pg_' ORDER BY 1,2,3" > "/tmp/$db"
    done
    cmp /tmp/fixture /tmp/restored
    dropdb fixture
    dropdb restored
done
SQLTEST
