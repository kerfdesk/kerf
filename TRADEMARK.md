# KERF name, logo and official builds

KERF's source code is source-available under the **Business Source License 1.1** (BSL 1.1,
[LICENSE](LICENSE); Licensor: KERF). What you may do with the code is set by that license and its
Additional Use Grant, and nothing in this document adds to those rights or takes any of them away.

The license covers code, not names: by its own terms it grants no right in any trademark or logo
of the Licensor. The **name "KERF"**, the **KERF logo** (the wordmark and icon in
`ui/src/components/KerfLogo.tsx`, `ui/public/` and `crates/kerf/assets/`) and the right to call a
build an **official KERF build** are not granted by it. This page says what you can do with them.

## Official builds

An official KERF build is one published by the maintainers from this repository's release
workflow (`.github/workflows/release.yml`): it comes with SHA-256 checksums and a build provenance
attestation, carries the publisher's builder address, and charges the published fee
(0.2 bps on HIP-3 growth-mode markets, 0.5 bps elsewhere) through `CertifiedOrderBatch`. Only
these builds may be called "KERF" without further qualification.

## What you can do without asking

- Say what is true: "works with KERF", "a fork of KERF", "based on KERF", reviews, tutorials,
  articles and talks.
- Redistribute official builds unmodified, with their checksums and the LICENSE file.
- Build the unmodified source for yourself. Such builds identify themselves ("local test build",
  "developer build") and must not be distributed as official builds.

## Forks and modified versions

Whether a modified version may be made, shared or used is decided by the license, not by this
page: it permits non-production use, and its Additional Use Grant does not cover production use of
a modified build, in particular one that changes the fee model (removes or changes the builder
fee, the builder address or `CertifiedOrderBatch`). Where the license lets you distribute a
modified version, you must also:

- give it **another name and another logo**, in the user interface, the window and tab title,
  the icon, the binary names and the package metadata;
- not present it as KERF, as an official build, or as endorsed by the KERF maintainers;
- keep the license with it, as the BSL requires for every copy, and may say
  "based on KERF (BSL 1.1)" with a link to this repository.

The name stays with the project, so users always know which build they are running and who stands
behind it.

## Questions

Open an issue in the repository. Permission beyond this page must be given in writing by the
Licensor (KERF).
