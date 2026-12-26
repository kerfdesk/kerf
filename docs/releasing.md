# Releasing

The tree carries `DEFAULT_BUILDER_ADDRESS` and `REPO_URL` in
[`crates/kerf/src/config.rs`](../crates/kerf/src/config.rs) and the version in `[workspace.package]` of
`Cargo.toml` and in `ui/package.json` (after a version change run
`cargo update --workspace --offline`: the builds use `--locked`). Run `./scripts/build.ps1 -Strict`
locally, or push a `v1.2.3` tag and let [`release.yml`](../.github/workflows/release.yml) build,
test, checksum and attest all three platforms; both check the address and the repository in the
source and ask the built binary what it carries (`kerf build-info`). How to verify a published
build: [SECURITY.md](../SECURITY.md#verifying-a-download).

The release also carries this folder as `kerf-docs.pdf` and `kerf-docs.zip`
([`docs-bundle.mjs`](../scripts/docs-bundle.mjs): `node scripts/docs-bundle.mjs` writes both into `dist/docs`; it needs
Chrome or Edge). A link of the docs that leads nowhere stops it.
