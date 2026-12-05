## What changes

One change. What it does for a user, and why.

## How it was tested

The commands you ran and their results. For a fix: the name of the regression test, and that it
fails without the fix.

## Checklist

- [ ] `cargo fmt --all --check`
- [ ] `cargo clippy --workspace --all-targets --locked -- -D warnings`
- [ ] `cargo test --workspace --locked`
- [ ] `cd ui && npm test` (with a browser, if the UI changed) and `cd website && npm run build && npm test` (if `ui/src` or `website/` changed)
- [ ] No new network host: the allow-list in `crates/hl-core/src/endpoints.rs` is unchanged
- [ ] No new dependency, or the reason is stated above and the lock file is committed
- [ ] The fee path is unchanged: orders go out only as a `CertifiedOrderBatch`, the builder code is attached only in `crates/hl-core/src/builder.rs`, no developer feature reaches a release build
- [ ] `README.md`, `CHANGELOG.md` and `docs/` say what the code now does
- [ ] No key, token, secret, journal or log in the diff
