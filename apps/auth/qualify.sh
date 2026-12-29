#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
bun run build
if [[ -z "${AUTH_TEST_CORE:-}" ]]; then
  cargo build --locked -p server
  export AUTH_TEST_CORE="$PWD/../../target/debug/server"
fi
fixture="$(mktemp -d)"
pg="spitzli-auth-pg-${fixture##*.}"
mail="spitzli-auth-mail-${fixture##*.}"
trap 'docker rm -f "$pg" "$mail" >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
umask 077
export POSTGRES_PASSWORD
POSTGRES_PASSWORD="$(openssl rand -hex 32)"
docker run -d --rm --name "$pg" -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:19.0-alpine >/dev/null
port="$(docker port "$pg" 5432/tcp)"
export AUTH_TEST_DATABASE="postgresql://postgres:${POSTGRES_PASSWORD}@${port}/postgres"
for i in {1..100}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 >/dev/null 2>&1; then break; fi
  sleep 0.2
done
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' \
  -keyout "$fixture/key.pem" -out "$fixture/ca.pem" >/dev/null 2>&1
docker run -d --rm --name "$mail" -p 127.0.0.1::8025 -p 127.0.0.1::1025 \
  -v "$fixture/key.pem:/mail-key.pem:ro" -v "$fixture/ca.pem:/mail-cert.pem:ro" \
  -e MP_SMTP_TLS_CERT=/mail-cert.pem -e MP_SMTP_TLS_KEY=/mail-key.pem -e MP_SMTP_REQUIRE_STARTTLS=true \
  axllent/mailpit:v1.27.11 >/dev/null
export AUTH_TEST_INBOX="http://$(docker port "$mail" 8025/tcp)"
export NODE_EXTRA_CA_CERTS="$fixture/ca.pem"
export SPITZLI_AUTH_SMTP_URL_FILE="$fixture/smtp"
export SPITZLI_AUTH_DATABASE_URL_FILE="$fixture/postgres"
export SPITZLI_AUTH_SECRET_FILE="$fixture/secret"
printf '%s\n' "smtp://$(docker port "$mail" 1025/tcp)" > "$SPITZLI_AUTH_SMTP_URL_FILE"
printf '%s\n' "$AUTH_TEST_DATABASE" > "$SPITZLI_AUTH_DATABASE_URL_FILE"
openssl rand -hex 32 > "$SPITZLI_AUTH_SECRET_FILE"
bun qualify.ts
