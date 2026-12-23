set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

contracts-generate:
    bun run contracts:generate

contracts-check:
    bun run contracts:check
    bun run contracts:check
    if [[ -n "${CLOUD_CONTRACT_BASELINE:-}" ]]; then node_modules/.bin/buf breaking --against "$CLOUD_CONTRACT_BASELINE"; fi

buf-public-check:
    bash tools/buf-public-modules.sh

buf-public-push:
    bash tools/buf-public-modules.sh publish

docs-check:
    bun tools/docs-check.mjs

layout-check:
    bun tools/layout-check.mjs

deny-check:
    cargo deny check

plugin-sources:
    bun tools/plugin-sources.ts

check: plugin-sources contracts-check docs-check layout-check deny-check
    cargo fmt --all -- --check
    cargo build --locked --workspace
    cargo clippy --locked --workspace --all-targets -- -D warnings
    cargo test --locked --workspace
    cargo test --locked -p maylily --all-features
    cargo build --locked -p server --no-default-features --features postgres,runtime-adapters --target-dir target/minimal
    cargo tree --locked -p server --no-default-features --features postgres,runtime-adapters -e features -i provider
    bun run typecheck
    bun run lint
    bun run plugins:check
    bun run web:check
    bun run web:build
    python3 tools/plugin-org-release.test.py
    bun --no-env-file tools/check-development-cli.mjs
    node --experimental-strip-types tests/plugin-sdk-node.ts
    node tools/plugin-dev/check.mjs
    node tools/plugin-dev/check-all.mjs
    bun test

test-api: plugin-sources
    cargo build --locked --workspace
    bun tools/sandbox.ts test

test-organization-onboarding: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts organization-onboarding

test-instances: plugin-sources
    cargo build --locked -p server -p remote-provider
    bun tools/sandbox.ts instances

test-instance-worker: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts instance-worker

test-rollout previous="": plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts rollout {{quote(previous)}}

test-plugin-database-recovery: plugin-sources
    cargo build --locked -p server
    bash tools/test-plugin-database-recovery.sh

test-zitadel: plugin-sources extension-descriptor
    cargo build --locked -p server
    cargo build --locked -p m5-project-status-provider
    bun tools/sandbox.ts zitadel

test-identity-zitadel: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts identity-zitadel

demo: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts serve

demo-ui: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts demo-ui

test-demo-ui: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts demo-ui --test

demo-console: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts demo-console

test-demo-console-mail: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts demo-console --test-email

baseline: plugin-sources
    cargo build --locked -p server --no-default-features --features postgres,runtime-adapters --target-dir target/minimal
    bun tools/sandbox.ts baseline

bundle: contracts-check docs-check
    bash tools/bundle.sh

test-docker: plugin-sources
    cargo build --locked --workspace
    bun tools/sandbox.ts docker

test-database-queue: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts database-queue

test-rabbitmq: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts rabbitmq
    bun tools/sandbox.ts rabbitmq-topic
    bun tools/sandbox.ts rabbitmq-stream

test-file-storage:
    bash tools/test-file-storage.sh

test-dragonfly: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts dragonfly
    bun tools/sandbox.ts dragonfly-tls

bench-postgres: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts postgres-load

bench-workers: plugin-sources
    cargo build --locked --release -p server
    bun tools/sandbox.ts postgres-workers

bench-sustained lanes="1": plugin-sources
    cargo build --locked --release -p server
    bun tools/sandbox.ts postgres-sustained {{lanes}}

extension-descriptor:
    mkdir -p target
    node_modules/.bin/buf build --config '{"version":"v2","modules":[{"path":"contracts","excludes":["contracts/example"]},{"path":"examples/m5-project-status"}]}' --path examples/m5-project-status/example/projectstatus/v1/project_status.proto --as-file-descriptor-set --exclude-imports -o target/m5-project-status.bin

bundle-extension: plugin-sources bundle extension-descriptor
    cargo build --locked -p server
    bun tools/bundle-extension.mjs

test-extension: plugin-sources extension-descriptor
    cargo build --locked -p server
    target/debug/server validate-extension examples/m5-project-status/manifest.yml target/m5-project-status.bin
    cargo build --locked -p m5-project-status-provider -p spitzli-cli
    bun tools/sandbox.ts extension
    bun tools/sandbox.ts extension-private

test-config: plugin-sources extension-descriptor
    cargo build --locked -p server -p m5-project-status-provider -p zitadel-identity-provider
    bun tools/sandbox.ts installation-config

# Validate, install, configure and call a plugin from a separate checkout, such as spitzli/cloud-plugin-template.
test-plugin dir provider: plugin-sources
    cargo build --locked -p server
    bun tools/sandbox.ts plugin {{quote(dir)}} {{quote(provider)}}

test-extension-sdk: bundle-extension
    version=$(target/debug/server describe-extension examples/m5-project-status/manifest.yml target/m5-project-status.bin | bun -e 'process.stdout.write((await Bun.stdin.json()).version)'); SPITZLI_EXTENSION_SDK_ARCHIVE="$PWD/target/spitzli-project-status-$version.tar.gz" just test-extension

kubernetes-sandbox:
    mkdir -p target/spitzli-dev
    KUBECONFIG="$PWD/target/spitzli-dev/admin.kubeconfig" minikube start --profile spitzli-dev --driver=docker --container-runtime=containerd --cpus=2 --memory=3072 --keep-context --kubernetes-version=v1.35.1 --insecure-registry=localhost:5000
    KUBECONFIG="$PWD/target/spitzli-dev/admin.kubeconfig" minikube addons enable registry --profile spitzli-dev

test-kubernetes: plugin-sources kubernetes-sandbox
    cargo build --locked --workspace
    bun tools/sandbox.ts kubernetes

test-domain-routing: plugin-sources kubernetes-sandbox
    cargo build --locked --workspace
    bun tools/sandbox.ts domain-routing

# Private operator gateway, isolated provider process, local IdP and disposable databases.
test-plugin-control: plugin-sources
    cargo build --locked -p server --bin server --example plugin-control-demo --example plugin-control-transports
    python3 -B tests/plugin_control.py
    python3 -B tests/plugin_control_native.py

# Assemble a new release candidate without publishing it or starting a service.
package-plugin definition binary descriptor output:
    python3 tools/package-plugin.py {{quote(definition)}} {{quote(binary)}} {{quote(descriptor)}} {{quote(output)}}
