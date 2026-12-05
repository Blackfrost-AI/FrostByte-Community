# FrostByte V3.0 version matrix

This is the release-facing version map for the public V3.0 source tree. It
records the active product version, its derived identities, and the immutable
records of earlier releases.

## Active identity

| Surface | Expected value | Derivation |
|---|---|---|
| `package.json` | `3.0.0` | **Single source of truth** |
| `package-lock.json` root fields | `3.0.0` | npm lockfile metadata |
| `docs/RELEASE-NOTES.md` leading entry | `# FrostByte 3.0.0 ...` | Release history |
| Electron `app.getVersion()` / `Info.plist` | `3.0.0` | Derived from `package.json` at build time |
| Welcome, About, diagnostics, CLI `--version` | `3.0.0` | Runtime package-derived |
| Website `PRODUCT_VERSION` | `3.0.0` | Separate site repository; checked when a site checkout is present |

Historical release-note sections, published artifact manifests, dependency
versions, protocol versions, and the versioned legal acceptance record are not
swept by a product-version bump. The legal revision remains
`frostbyte-terms-2026-11-23-v1` with privacy notice
`frostbyte-privacy-2026-10-12-v1`.

## Tracking gates

- `npm run version:sync` proves parity across lockfile, release notes, runtime
  UI wiring, diagnostics, and, when present, the website checkout.
- `npm test` includes version-sync, release-process, release-tracking, and
  release-hardening checks.
- `npm run release:check` is the release-time gate.
- `node scripts/release.mjs begin dist` prepares a clean source tree;
  native `stage` receipts and `assemble` prove one frozen source revision.
- `node scripts/test-packaged.js <app>` verifies packaged identity and desktop
  behavior against the explicit app bundle.

Use `npm version <semver> --no-git-tag-version` for future bumps, then update the
release-note entry and any website identity together. Do not globally replace
version strings.

## Public release boundary

The public 3.0.0 source and artifacts are built only after the public legal
revision is present in this repository. The 2.0.0 release tag and artifacts are
immutable and keep their original legal and checksum records. A website
release record must name the exact public tag, six artifact sizes and SHA-256
hashes from the assembled manifest, plus `SHA256SUMS-3.0.0` and its detached
signature. The site is the separate `Blackfrost-AI/frostbyte-site` repository;
the OSS source repo can be checked and released without a `site/` checkout.

## Verification receipts to record

- source commit and annotated tag
- native build-info receipts and `release-manifest.json`
- `SHA256SUMS-3.0.0`, detached signature, and pinned publisher fingerprint
- packaged tests and local install verification
- uploaded object generations and byte-for-byte hash verification
- website commit, App Hosting rollout, and live download/checksum checks