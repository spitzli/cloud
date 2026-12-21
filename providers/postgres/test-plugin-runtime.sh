#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo test --locked --offline -p spitzli-postgres --lib plugin_runtime::tests:: --no-run
cargo run --locked --offline --quiet -p spitzli-postgres --example runtime_contract |
    diff -u contracts/spitzli/plugin/runtime/v1/actions.json -
exec python3 -B tests/plugin_runtime_fixture.py
