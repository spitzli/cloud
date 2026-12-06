set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

contracts-generate:
    bun run contracts:generate

contracts-check:
    bun run contracts:check
    bun run contracts:check
    if [[ -n "${CLOUD_CONTRACT_BASELINE:-}" ]]; then node_modules/.bin/buf breaking --against "$CLOUD_CONTRACT_BASELINE"; fi

docs-check:
    bun tools/docs-check.mjs

check: contracts-check docs-check
    cargo fmt --all -- --check
    cargo build --locked --workspace
    cargo clippy --locked --workspace --all-targets -- -D warnings
    cargo test --locked --workspace
    cargo test --locked -p maylily --all-features
    cargo build --locked -p server --no-default-features --target-dir target/minimal
    cargo tree --locked -p server --no-default-features -e features -i provider
    bun run typecheck
    bun run lint
    bun test

test-api:
    cargo build --locked --workspace
    bun tools/sandbox.ts test

test-zitadel:
    cargo build --locked -p server
    bun tools/sandbox.ts zitadel

demo:
    cargo build --locked -p server
    bun tools/sandbox.ts serve

baseline:
    cargo build --locked -p server --no-default-features --target-dir target/minimal
    bun tools/sandbox.ts baseline

bundle: contracts-check docs-check
    bash tools/bundle.sh

test-docker:
    cargo build --locked --workspace
    bun tools/sandbox.ts docker

test-dragonfly:
    cargo build --locked -p server
    bun tools/sandbox.ts dragonfly
    bun tools/sandbox.ts dragonfly-tls

bench-postgres:
    cargo build --locked -p server
    bun tools/sandbox.ts postgres-load
