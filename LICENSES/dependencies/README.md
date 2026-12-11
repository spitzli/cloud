# Upstream notices for packaged Rust dependencies

Some Cargo archives omit their repository's license or attribution files.
The files here retain upstream license and notice text from the exact
Git revisions identified by those packages' `.cargo_vcs_info.json`.
`index.json` records the upstream repository, revision and matching
package versions. The Core distribution copies matching notices alongside
any license files already present in the Cargo source archive.

When updating a listed dependency, review its newly packaged files. If it
still omits notices, update the reference and the retained text together.

For `cms` and `p12-keystore`, the retained upstream declarations offer
Apache-2.0 alongside MIT. The bundle includes the declarations and the
Apache-2.0 text for those packages.
