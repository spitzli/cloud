#!/usr/bin/env bash
# Ubuntu GitHub-hosted runners. Install before any sandbox or restore step.
set -euo pipefail
source /etc/os-release
key=/usr/share/keyrings/spitzli-pgdg.asc
curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo tee "$key" >/dev/null
gpg --show-keys --with-colons "$key" | grep -q '^fpr:::::::::B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8:'
echo "deb [signed-by=$key] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
    | sudo tee /etc/apt/sources.list.d/spitzli-pgdg.list >/dev/null
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends postgresql-client-19
echo /usr/lib/postgresql/19/bin >> "$GITHUB_PATH"
/usr/lib/postgresql/19/bin/psql --version | grep -E '^psql \(PostgreSQL\) 19\.'
