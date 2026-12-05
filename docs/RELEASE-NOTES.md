# FrostByte 3.0.0 — Recovery, Accessibility, and Transfer Reliability

FrostByte 3.0.0 focuses on making the everyday app more resilient and easier to
use: interrupted Hugging Face publications recover cleanly, disk and hard-link
edges no longer produce false errors, batched remote controls refresh the right
state, and keyboard/screen-reader behavior is more predictable. Model cards also
render common entities and raw HTML more faithfully while keeping the reviewed
external-link boundary.

## Added

- Recovery for the final Hugging Face publication steps, including crash-created
  sidecar links and verified copies on filesystems without hard links.
- A finalization disk-space check before the copy fallback, so a completed
  partial is preserved with a clear retry path instead of failing with ENOSPC.
- Stable focus handling for root transfer controls, asynchronous Model Share
  results, and catalog rows.
- Accessibility and keyboard coverage for catalog rows, toolbar selection,
  saved-links export, and third-party model-card image loading.

## Changed

- Completed IPFS files remain usable after users create hard links; inventory
  and sharing now distinguish a hard-linked copy of verified bytes from a
  replaced file.
- An explicit torrent resume now overrides an earlier automatic low-space pause
  without immediately re-pausing or emitting a contradictory notification.
- Batched pause/resume operations refresh device state before the final render,
  and cancellation still refreshes work that completed earlier in the batch.
- Model-card links are emitted only when the reviewed external-link opener can
  accept them. Raw HTML links with nested inline formatting and table cell
  boundaries now retain their content.
- Saved-links export only offers “Create missing local links…” when that action
  can succeed, and library/sheet views keep selection state consistent.

## Fixed

- Hugging Face sidecars left between hard-link publication and temporary-name
  cleanup are recognized without weakening the ordinary hard-link policy.
- Markdown entities such as `&copy;`, `&nbsp;`, and `&rarr;` render as intended
  instead of being double-escaped, while code spans remain literal.
- Raw HTML anchors such as `<a><strong>label</strong></a>` keep their links, and
  raw table cells no longer run together.
- The third-party image load button is exposed as a real control instead of
  being flattened inside an image role.
- Catalog checkbox keyboard activation no longer double-triggers row actions.

## Legal and public source

This public source tree preserves the owner-approved legal revision with terms
`frostbyte-terms-2026-11-23-v1` and privacy notice
`frostbyte-privacy-2026-10-12-v1`. Those versioned notices are independent of the
product version. The v3.0.0 public artifacts are built from this public source
tree after the November 23 legal revision; the older v2.0.0 installers remain
immutable and embed their original notice text.

## Verification

- Full unit and integration suite, production dependency audit, complete
  Playwright desktop suite, release tests, and `release:check` pass.
- Packaged macOS, Windows, and Linux artifacts are built from one frozen public
  source commit and verified against `SHA256SUMS-3.0.0` and its detached
  publisher signature before the website is updated.

# FrostByte 2.0.0 — Local AI Assistant, Model Integrity Gates, and Honest Version Tracking

FrostByte 2.0.0 adds a device-local AI assistant sidebar, cryptographic integrity
gates for P2P-shared models, and the AEON Model Share integration, on top of the
verified 1.2.0 download and fleet foundation.

## Added

- AI Assistant sidebar (Beta): general chat against models already loaded on your
  devices. Local runtimes are discovered automatically — no endpoint setup in
  Settings — and every model on every connected device is listed in one picker.
  A managed llama.cpp runtime (pinned build b12584) ships inside the app and is
  signature-verified at launch.
- Model integrity gates for P2P sharing: format-safety checks before a shared
  model is accepted, Hugging Face hash anchoring for provenance, completion gates
  on real transfers, TOCTOU-safe review, and revocation warnings that survive
  restarts. Single-file scans and share/launch gates are enforced in the desktop
  app, not only on the website.
- AEON Model Share integration: share and receive model bundles with the AEON
  workflow merged into the Community edition.
- My HF account surface and in-app account management groundwork, aligned with
  the website's pubkey-canonical identity (handle alias preserved).
- Version tracking: the app and website now agree on the product version, and the
  download page serves only verified, published artifacts.

## Changed

- The Models tab is now Search, matching what it does.
- FrostNet in the app shows a Coming Soon placeholder while the community home
  (updates, shared models, connections) is built; the website /frostnet discovery
  utility remains live.
- Managed-runtime and assistant surfaces follow the active theme.

## Fixed

- Assistant sidebar theme switching and managed-runtime panel styling follow-ups
  from the 2.0 development cycle.
- Transfer review hardening: risky loose files and mid-review swaps are caught by
  the integrity gates instead of being published silently.

## Verification

- Source regression at the release commit: 893 unit tests and 210 end-to-end
  tests pass (9 hardware-only skips), including the full integrity suite with a
  real two-seed loopback transfer.
- Packaged suite against the installed bundle: 210 passed / 9 skipped, all 8
  integrity specs green; installed-app verifier PASS; codesign deep-strict PASS;
  pinned llama.cpp runtime verified; real-GGUF load + completion smoke passed.
- macOS artifacts are signed with the FrostByte Developer ID certificate
  (hardened runtime, library validation). Apple notarization is not yet applied
  to public installers, so macOS may require right-click → Open on first launch.
  Windows and Linux artifacts are unsigned. The checksum list for every platform
  carries a detached publisher signature: verify any download against
  SHA256SUMS-2.0.0 and SHA256SUMS-2.0.0.asc before installing.

## Known limitations

- The AI Assistant is Beta plumbing for general chat only. GPU-fit questions,
  download orchestration, and security scanning are future work; antivirus
  scanning of shared models is explicitly deferred.
- FrostNet community home content and backend are not complete; the app section
  is intentionally inactive.
- macOS Gatekeeper, Windows SmartScreen, and Linux package managers will warn
  about installers that are unnotarized or unsigned; verify the publisher
  signature on the checksum list, then use right-click → Open on macOS.
  Apple notarization of public installers is planned for a follow-up build.