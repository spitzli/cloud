# Spitzli Cloud licensing policy

Spitzli Cloud is open source. Individuals and businesses can run and
self-host the software under its open-source licenses. The license of a
component follows the table below and its own notices.

| Component | License |
| --- | --- |
| Core server, account service and product consoles under `apps/server`, `apps/auth`, `apps/console`, `apps/operator` and `apps/ui` | [AGPL-3.0-only](LICENSE) |
| Internal Core domain, storage and authorization crates under `crates/domain`, `crates/storage-contract` and `crates/iam`, and the Core PostgreSQL backend under `providers/postgres` | [AGPL-3.0-only](LICENSE) |
| Public API and plugin schemas in `contracts`, generated references, CLI and client SDKs | [Apache-2.0](LICENSES/Apache-2.0.txt) |
| Wire, reusable provider interfaces and Plugin Host SDK, UI library, provider adapters other than the Core PostgreSQL backend, examples, documentation and tooling | [Apache-2.0](LICENSES/Apache-2.0.txt) |
| Maylily implementation | [MIT](crates/maylily/LICENSE) |
| Independent plugins, vendor assets and upstream software | Their own licenses and notices, including [App Domains](https://github.com/cloud-plugin/app-domains/blob/main/LICENSE) and the Zitadel Login V2 material used by the login build |

Other first-party files remain Apache-2.0 unless a file or component declares
a separate license. Cargo's Apache-2.0 workspace default is retained for
reusable crates and the App Domains submodule. Internal AGPL crates declare
their license explicitly.

## Use, extend and distribute

Connecting a client or a separately deployed plugin to the public API does
not by itself make its implementation part of Core. Publish and consume
plugin contracts using the Apache-2.0 schema and SDK artifacts. A plugin that
links internal Core crates or is compiled into a combined Core executable
needs separate license analysis for that combined work. Merely labeling a
crate or moving a component to its own process does not settle that analysis.

Preserve applicable copyright, license and attribution notices when
redistributing. When conveying Core binaries or running a modified Core that
users interact with over a network, follow the AGPL terms for providing the
Corresponding Source. Release artifacts and hosted deployments need a source
offer for the exact build, including required build scripts and pinned
submodule material. Give recipients the applicable license texts and notices.

The Greenfield beta will be the first Spitzli Cloud release. Keep the
[Apache notice](LICENSES/NOTICE-Apache-2.0.txt) with Apache-licensed artifacts
and the applicable notices with bundled third-party components.

## Contribute and get support

Intentional contributions use the license of the component they modify.
Contributors retain their copyright and should identify the provenance and
license of any material they import. Submitting a contribution does not
transfer copyright or grant a separate proprietary licensing exception.

Paid hosting, maintenance and support can be offered alongside the
open-source software. See [commercial use and services](COMMERCIAL-LICENSING.md).
