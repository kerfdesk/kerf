# Reproducible Linux build

One command builds the `kerf` binary for Linux x86_64 in a pinned container and leaves the binary and
its SHA-256 on your machine. It is the browser-only desk (no window, no GTK, no WebKit), which is
what a server runs.

```sh
docker build -f Dockerfile.headless -o out .
```

Run it in a git checkout of the commit you want to check (the repository's `.gitattributes` keeps
every file on LF, so a checkout is byte for byte the source; a zip with other line endings is not).
It needs Docker with BuildKit, the default since Docker 23. Nothing is written to your machine but
`out/kerf` and `out/kerf.sha256`.

## Compare the hash

```sh
cat out/kerf.sha256        # <hash>  kerf
sha256sum out/kerf         # the same hash, computed again
```

On Windows: `Get-FileHash out\kerf -Algorithm SHA256`. Compare it with the hash of a second build of
the same commit, made on another machine (or with `--no-cache` on this one), or with the hash a
release lists for this build, if it lists one. The point is not to trust a number you were given but
to get the same one yourself from the source.

## What is deterministic, and what is not

The same `Dockerfile.headless`, the same commit and the same base images give the same bytes. What
makes it so:

- the toolchains: `node:24.21.0-bookworm` and `rust:1.98.1-bookworm`, by exact version, built for
  `linux/amd64` whatever machine runs Docker. Version tags can be re-pushed; to pin the images
  themselves, add `@sha256:<digest>` to the two `FROM` lines;
- the dependencies: `npm ci` against `ui/package-lock.json` and `cargo build --locked` against
  `Cargo.lock` (checksums of every crate), with the one vendored crate in `vendor/`;
- the profile of the workspace as it is (`[profile.release]` in `Cargo.toml`: one codegen unit,
  `panic = "abort"`, symbols stripped), no developer feature, `CARGO_INCREMENTAL=0`;
- no path of the build machine in the binary: `--remap-path-prefix` for the source folder, the cargo
  home and the Rust toolchain; a fixed `TZ`, `LC_ALL` and `SOURCE_DATE_EPOCH` (it sets the file time of
  `out/kerf`; pass `--build-arg SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)` to use the commit's).

Before it compiles, the build repeats the strict gate of `scripts/build.sh --strict`: the builder
address and the published repository must be in the source. After it, `kerf build-info` must say
`kind=release build`, `window=browser` and carry that address and repository, or the build fails.

What is not expected to match:

- the binaries of the GitHub release. They are built on GitHub's runners, by the release workflow,
  without these flags, and they are verified another way: `SHA256SUMS.txt` and a signed build
  provenance attestation (`gh attestation verify <file> --repo kerfdesk/kerf`);
- the Windows and macOS binaries, which are built with their own toolchains, carry their own window
  and resources, and are packed differently from the Linux one;
- a binary from your own `cargo build`: another compiler, other paths, other system libraries.

The build is set up for byte-for-byte repeatability, and it is confirmed only when two builds you made
print the same hash. If they do not, that is a bug: open an issue with both hashes and the output of
`docker build ... --progress=plain`.

The binary is linked against the glibc of Debian 12 and needs no OpenSSL (TLS is rustls, as in the
release), so it needs a system at least that new: Debian 12 or later, Ubuntu 24.04 or later, or a container
of those. The release's own Linux binary is built with cargo-zigbuild for glibc 2.31 and runs on older systems too.

## Run it headless on a VPS over an SSH tunnel

The desk listens on `127.0.0.1` only. Reach it from your own machine through an SSH forward, so the
agent key lives on the server and your machine shows a page.

1. On the VPS: copy `out/kerf` there, `chmod +x kerf`, and run `./kerf run --headless --paper`
   (`--live` only after you have set the account up; `--api` switches the automation API on).
2. On the VPS, in another shell with the same config folder: `./kerf attach --print` prints the
   sign-in link, `http://127.0.0.1:8787/?k=...`.
3. On your machine: `ssh -N -L 8787:127.0.0.1:8787 user@vps`. Use the same port on both sides: the
   desk accepts only its own port as the origin of a page.
4. Open the link of step 2 in your browser with `localhost` in place of `127.0.0.1`
   (`http://localhost:8787/?k=...`). A browser sends the cookies of `127.0.0.1` to every port of it,
   so by number the server's page would be sent the sign-in of a KERF that runs on your own machine;
   by name it is another host. (Two desks opened by name still share cookies, so each server gets a port of
   its own.) (`kerf server install` does all of this in one command,
   and its link says `localhost` already: [server.md](server.md).) On a server the agent key goes into the encrypted vault
   next to the config (`KERF_VAULT_PASSWORD` or `KERF_VAULT_PASSWORD_FILE`), never to your machine.
5. Never publish port 8787 itself: no reverse proxy, no firewall rule, no public tunnel. The
   forward above is the only way in. Details: [features.md](features.md#headless-desk-bots-and-intents), "Headless desk, bots and intents" and [trust-model.md](trust-model.md), "Trust
   model", and [SECURITY.md](../SECURITY.md).
