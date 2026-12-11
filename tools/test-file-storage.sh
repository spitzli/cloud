#!/usr/bin/env bash
# Runs against disposable, loopback-only services with synthetic data.
set -euo pipefail

cd "$(dirname "$0")/.."
bun tools/plugin-sources.ts
cargo test --locked -p spitzli-file-storage
cargo test --locked -p server --features file-storage --lib storage::files::tests
tmp="$(mktemp -d)"
s3="cloud-files-s3-${tmp##*.}"
sftp="cloud-files-sftp-${tmp##*.}"
trap 'docker rm -f "$s3" "$sftp" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT

export FILE_FIXTURE_KEY="fixture$(openssl rand -hex 8)"
export FILE_FIXTURE_SECRET="$(openssl rand -hex 24)"
export MINIO_ROOT_USER="$FILE_FIXTURE_KEY" MINIO_ROOT_PASSWORD="$FILE_FIXTURE_SECRET"
docker run -d --rm --pull=never --name "$s3" -p 127.0.0.1::9000 \
    -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD \
    -e MINIO_API_CORS_ALLOW_ORIGIN=https://console.fixture.example \
    quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z server /data >/dev/null
export FILE_FIXTURE_S3="http://$(docker port "$s3" 9000/tcp)"
for attempt in {1..40}; do
    if curl --silent --fail "$FILE_FIXTURE_S3/minio/health/ready" >/dev/null; then break; fi
    if [[ "$attempt" = 40 ]]; then echo "MinIO fixture did not become ready" >&2; exit 1; fi
    sleep 0.25
done
export MC_HOST_fixture="http://$FILE_FIXTURE_KEY:$FILE_FIXTURE_SECRET@127.0.0.1:9000"
docker run --rm --pull=never --network "container:$s3" -e MC_HOST_fixture \
    quay.io/minio/mc:RELEASE.2025-08-13T08-35-41Z mb fixture/file-fixture >/dev/null
unset MC_HOST_fixture MINIO_ROOT_USER MINIO_ROOT_PASSWORD

ssh-keygen -q -t ed25519 -N '' -f "$tmp/fixturea"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/fixtureb"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/host"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/wrong"
cat > "$tmp/sshd.conf" <<'CONFIG'
Port 2222
HostKey /fixture/host
AuthorizedKeysFile /etc/ssh/fixture_keys/%u
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
AllowUsers fixturea fixtureb
DisableForwarding yes
Subsystem sftp internal-sftp
ChrootDirectory /jails/%u
ForceCommand internal-sftp
CONFIG
docker run -d --rm --pull=never --name "$sftp" -p 127.0.0.1::2222 \
    -v "$tmp:/fixture:ro" --entrypoint /bin/sh \
    lscr.io/linuxserver/openssh-server@sha256:161e0b670b31d9539ca1718bc5943e981779331b4e1c9d32e8929d7652a1f22f -eu -c '
    install -d /run/sshd /etc/ssh/fixture_keys
    for user in fixturea fixtureb; do
        adduser -D -H -h / -s /bin/sh "$user"
        install -d -m 755 "/jails/$user"
        install -d -m 700 -o "$user" "/jails/$user/files"
        install -m 644 "/fixture/$user.pub" "/etc/ssh/fixture_keys/$user"
    done
    printf fixture > /jails/fixtureb/files/0000000000000000000000000000000a
    chown fixtureb /jails/fixtureb/files/0000000000000000000000000000000a
    chmod 755 /jails/fixtureb/files
    chmod 644 /jails/fixtureb/files/0000000000000000000000000000000a
    ln -s /jails/fixtureb/files/0000000000000000000000000000000a /jails/fixturea/files/0000000000000000000000000000000a
    exec /usr/sbin/sshd.pam -D -e -f /fixture/sshd.conf
' >/dev/null

port="$(docker port "$sftp" 2222/tcp)"
port="${port##*:}"
export FILE_FIXTURE_SSH="ssh://127.0.0.1:$port"
export FILE_FIXTURE_SSH_WRONG_HOST_KEY="ssh://localhost:$port"
export FILE_FIXTURE_SSH_KEY="$tmp/fixturea"
export FILE_FIXTURE_SSH_OTHER_KEY="$tmp/fixtureb"
{
    printf '[127.0.0.1]:%s %s\n' "$port" "$(cut -d' ' -f1,2 "$tmp/host.pub")"
    printf '[localhost]:%s %s\n' "$port" "$(cut -d' ' -f1,2 "$tmp/wrong.pub")"
} > "$tmp/known_hosts"
export FILE_FIXTURE_SSH_CONFIG="$tmp/ssh.conf"
cat > "$FILE_FIXTURE_SSH_CONFIG" <<CONFIG
Host *
    UserKnownHostsFile $tmp/known_hosts
    GlobalKnownHostsFile /dev/null
    BatchMode yes
    IdentitiesOnly yes
    IdentityAgent none
    AddressFamily inet
    CheckHostIP no
CONFIG
mkdir "$tmp/bin"
export FILE_FIXTURE_OPENSSH="$(command -v ssh)"
cat > "$tmp/bin/ssh" <<'SH'
#!/bin/sh
exec "$FILE_FIXTURE_OPENSSH" -F "$FILE_FIXTURE_SSH_CONFIG" "$@"
SH
chmod +x "$tmp/bin/ssh"
export PATH="$tmp/bin:$PATH"

# Verify startup through the same pinned client used by the adapter.
for attempt in {1..40}; do
    if printf 'pwd\n' | sftp -S "$tmp/bin/ssh" -i "$FILE_FIXTURE_SSH_KEY" -b - \
        "sftp://fixturea@127.0.0.1:$port" >/dev/null 2>&1; then break; fi
    if [[ "$attempt" = 40 ]]; then docker logs "$sftp"; exit 1; fi
    sleep 0.25
done
cargo test --locked -p server --features file-storage --lib storage::files::tests -- --ignored
cargo build --locked -p server -p spitzli-cli --features server/file-storage,spitzli-file-storage/fixture
bun tools/sandbox.ts file-objects
