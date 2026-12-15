#!/usr/bin/env bash
# Local smoke with a disposable project and no published ports.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
org=$(date +%s%N)
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
runner=
cleanup() {
  if [[ -n "$runner" ]]; then kill "$runner" || true; fi
  if [[ -f "$work/state/spitzli-$org/compose.yaml" ]]; then
    docker compose -p "spitzli-$org" -f "$work/state/spitzli-$org/compose.yaml" down
  fi
  rm -rf "$work"
}
trap cleanup EXIT
openssl rand -hex 32 > "$work/token"
cat > "$work/compose.yml" <<'YAML'
services:
  app:
    image: alpine@sha256:5291449c3df73caf6ed85e649dec1b9e818b39a5d8c871e97afc13e9cd5e8fa8
    network_mode: none
    command: ["sleep", "180"]
    environment:
      - SPITZLI_ORGANIZATION
YAML
cat > "$work/cloud.yml" <<YAML
organization_only: true
organization_onboarding_identity:
  audience: local
  client_id: local
  userinfo_url: https://example.invalid/userinfo
organization_onboarding_token_file: onboarding.secret
saas:
  engine: compose
  artifact: compose.yml
  sha256: $(sha256sum "$work/compose.yml" | cut -d' ' -f1)
  endpoint: http://127.0.0.1:$port
  token_file: token
YAML
target/debug/server --config "$work/cloud.yml" saas-plan > "$work/approval"
bun examples/saas/reconciler.ts "${1:-$work/approval}" "$work/token" "$work/state" "$port" &
runner=$!
python3 - "$work" "$org" "$port" <<'PY'
import base64, json, pathlib, sys, time, urllib.error, urllib.request
root, org, port = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
body = json.loads((root / 'approval').read_text())
body['tenant'] = {'organization':org}
key = org + '-' + body['pin']
headers = {'Authorization': 'Bearer ' + (root / 'token').read_text().strip(), 'Idempotency-Key':key}
def send():
    req = urllib.request.Request(f'http://127.0.0.1:{port}/v1/installations/{org}', json.dumps(body).encode(), headers, method='PUT')
    with urllib.request.urlopen(req,timeout=25) as res:
        assert res.status == 200 and res.headers['x-spitzli-ready'] == key
body['artifact'] = 'Zml4dHVyZQ=='
for _ in range(30):
    try:
        send()
        raise RuntimeError('tampered artifact accepted')
    except urllib.error.HTTPError as error:
        assert error.code == 409
        break
    except urllib.error.URLError:
        time.sleep(0.1)
else:
    raise RuntimeError('runner did not start')
body['artifact'] = base64.b64encode((root / 'compose.yml').read_bytes()).decode()
send()
send()
PY
test "$(docker compose -p "spitzli-$org" -f "$work/compose.yml" exec -T app printenv SPITZLI_ORGANIZATION)" = "$org"
echo "Compose tenant deployment, replay and digest rejection passed"
