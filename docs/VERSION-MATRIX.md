# FrostByte 3.3.4 version matrix

This is the release-facing version map for the public 3.3.4 source tree. It
records the active product version, its derived identities, and the immutable
records of earlier releases.

## Active identity

| Surface | Expected value | Derivation |
|---|---|---|
| `package.json` | `3.3.4` | **Single source of truth** |
| `package-lock.json` root fields | `3.3.4` | npm lockfile metadata |
| `docs/RELEASE-NOTES.md` leading entry | `# FrostByte 3.3.4 ...` | Release history |
| Electron `app.getVersion()` / `Info.plist` | `3.3.4` | Derived from `package.json` at build time |
| Welcome, About, diagnostics, CLI `--version` | `3.3.4` | Runtime package-derived |
| Website `PRODUCT_VERSION` | `3.3.4` | Separate site repository; checked when a site checkout is present |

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

The 3.0.0, 3.3.3, 2.0.0, 1.2.0, and 1.0.0 public releases remain immutable. A 3.3.4 version bump must add a **new** website release record rather than rewrite earlier artifacts; until the new installers are built, staged, uploaded, and live-verified, the site may report the next version but must not claim it is publicly released.

Once the 3.3.4 artifact set is assembled, `site/src/lib/releases.ts` must declare `PRODUCT_VERSION = '3.3.4'`, `PRODUCT_RELEASE_STATUS = 'released'`, and exactly one `current: true` release at `3.3.4`. The `3.3.3`, `3.0.0`, `2.0.0`, `1.2.0`, and `1.0.0` records remain immutable. The website application lives in the separate `Blackfrost-AI/frostbyte-site` repository; app CI checks out a pinned site revision for the cross-repository contract checks, and local source checkouts that omit `site/` still pass with the website assertions explicitly skipped.

## Frozen identities (do not edit for a product bump)

| Identity | Reason |
|---|---|
| `site` `package.json` `0.1.0` | Private Next.js application version, not FrostByte desktop product version. |
| Published release records | Immutable published artifact manifests, checksums, sizes, and SHA-256 values. |
| Historical release-note sections | Point-in-time release history. |
| Dependency versions in `package-lock.json` and `THIRD_PARTY_NOTICES.md` | Third-party package identities. |
| `COMPANION_PROTOCOL_VERSION`, `HUB_API_VERSION`, `RECIPE_VERSION`, hostd versions | Independent protocol/API contracts. |
| `https://blackfrostai.com/frostbyte/updates/...` | External updater feed; changing it is a public release operation. |
| `site/src/app/globals.css` `(v1.2)` suite comment | Historical CSS cohort label, not a product version declaration. |

## Local source and release receipts

Record the final source commit, tag, artifact checksums, native verification,
publishing preconditions, live download checks, website rollout, and update-feed
receipts in this section when the 3.3.4 release has actually been published.

The versioned legal acceptance record and its notice text remain frozen: changing
those identifiers or clauses is a legal revision requiring an explicit owner
decision and fresh acceptance, not a mechanical version-string sweep. Frontend
UI labels and diagnostics derive from the runtime version.
