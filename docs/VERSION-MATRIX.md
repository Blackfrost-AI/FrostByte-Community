# FrostByte 3.4.0 version matrix

This is the release-facing version map for the 3.4.0 source tree. It records the active product version, its derived identities, frozen historical records, and the boundary between local source readiness and public release readiness.

## Active identity

| Surface | Expected value | Derivation | Status |
|---|---|---|---|
| `package.json` | `3.4.0` | **Single source of truth** | Authoritative |
| `package-lock.json` root fields | `3.4.0` | npm lockfile metadata | Must match |
| `docs/RELEASE-NOTES.md` leading entry | `# FrostByte 3.4.0 ...` | Release history | Must match |
| Electron `app.getVersion()` / packaged `Info.plist` | `3.4.0` | Derived from `package.json` by Electron/electron-builder | Verified after build |
| Welcome, About, diagnostics, CLI `--version` | `3.4.0` | Runtime/package-derived, no hard-coded product version | Enforced by tests |
| Website `PRODUCT_VERSION` | `3.4.0` | Explicit cross-repo release identity | Enforced by `scripts/sync-version.mjs` |
| Website downloadable release | Verified public artifact manifest | Separate immutable release record | See below |

## Tracking gates

- `node scripts/sync-version.mjs` proves active version parity across lockfile, release notes, runtime UI wiring, diagnostics, and website source identity.
- `npm run release:check` proves release notes, versioning docs, and signed-source tracking agree.
- `npm test` includes `tests/release-tracking.test.js` and `tests/release-process.test.js`.
- `node scripts/verify-installed.mjs` requires installed `CFBundleShortVersionString` and packaged app metadata to equal `package.json`.
- `node scripts/test-packaged.js <app>` verifies packaged identity and E2E behavior against the explicit candidate bundle.
- `cd site && npm test && npm run check` verifies site release invariants and production build.

Use `npm version <semver> --no-git-tag-version` for future bumps, then update the release-note entry and the website `PRODUCT_VERSION` together. Do not globally replace version strings: dependency versions, protocol versions, and old release records are distinct identities.

## Public release boundary

The 3.0.0 public release remains immutable. A 3.4.0 version bump must add a **new** website release record rather than rewrite earlier artifacts; until the new installers are built, staged, uploaded, and live-verified, the site may report the next version but must not claim it is publicly released.

Once the 3.4.0 artifact set is assembled, `site/src/lib/releases.ts` must declare `PRODUCT_VERSION = '3.4.0'`, `PRODUCT_RELEASE_STATUS = 'released'`, and exactly one `current: true` release at `3.4.0`. The `3.3.4`, `3.3.3`, `3.0.0`, `2.0.0`, `1.2.0`, and `1.0.0` records remain immutable. The website application lives in the separate `Blackfrost-AI/frostbyte-site` repository; app CI checks out a pinned site revision for the cross-repository contract checks, and local source checkouts that omit `site/` still pass with the website assertions explicitly skipped.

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
receipts in this section when the 3.4.0 release has actually been published.

The current Community legal revision remains `frostbyte-terms-2026-11-23-v1` with
privacy notice `frostbyte-privacy-2026-10-12-v1`.

The versioned legal acceptance record and its notice text remain frozen: changing
those identifiers or clauses is a legal revision requiring an explicit owner
decision and fresh acceptance, not a mechanical version-string sweep. Frontend
UI labels and diagnostics derive from the runtime version.
