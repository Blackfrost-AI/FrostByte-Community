# Changelog

All notable changes to FrostByte Community. Releases are published on
[GitHub Releases](https://github.com/Blackfrost-AI/FrostByte-Community/releases) with
OpenPGP-signed SHA256SUMS. Historical releases (1.2.0, 1.0.0) predate this
changelog; their notes live in the release archive.

## 3.3.4 — 2026-12-19

FrostByte 3.3.4 is a comprehensive hardening release addressing a full review of the desktop app, companion services, Hub API, cloud backend, website, and release tooling. It fixes persistence and missing-method failures, tightens integrity/attestation checks, closes hostd and Hub security gaps, hardens download redirects, and repairs release/CI gates and test coverage.

## 3.3.3 — 2026-12-05

FrostByte 3.3.3 introduces the geometry-aware Hardware-Fit engine, measured local `llama-bench` throughput, zero-copy Ollama/LM Studio bridges, allowlisted HF WebSeeds with canonical cross-machine swarms, the 5-pillar Model Safety Passport with OpenSSF Model Signing (OMS v1.0) & streaming Zip64/Jinja2 format checks, Extinction Risk & Preservation Autopilot, hash-pinned Ed25519 quant verification, Personal Mesh QR/Tailscale pairing, and open-core Team Governance & Lab Seedbox Kits.

## 3.0.0 — 2026-12-05

FrostByte 3.0.0 hardens interrupted-download recovery, cross-filesystem
finalization, transfer controls and accessibility. It also makes model-card
rendering and external-link handling more faithful without weakening the
reviewed local security boundary.

## Added

- Recovery for the final Hugging Face publication steps, including
  crash-created sidecar links and verified copies on filesystems without hard
  links.
- A finalization disk-space check before the copy fallback, with a retryable
  partial preserved.
- Stable focus handling for root transfer controls, asynchronous Model Share
  results, and catalog rows.
- Accessibility and keyboard coverage for catalog rows, toolbar selection,
  saved-links export, and third-party model-card image loading.

## Changed

- Completed IPFS files remain usable after users create hard links; inventory
  and sharing distinguish a verified hard-linked copy from a replaced file.
- An explicit torrent resume overrides an earlier automatic low-space pause
  without re-pausing or emitting a contradictory warning.
- Batched pause/resume operations refresh device state before the final render,
  and cancellation refreshes work completed earlier in the batch.
- Model-card links are emitted only when the reviewed external-link opener
  accepts them. Raw HTML links with inline formatting and table cell boundaries
  now retain their content.
- Saved-links export only offers “Create missing local links…” when it can
  succeed, and library/sheet views keep selection state consistent.

## Fixed

- Crash-window Hugging Face sidecar links are accepted without weakening the
  ordinary hard-link policy.
- Markdown entities such as `&copy;`, `&nbsp;`, and `&rarr;` are no longer
  double-escaped; code spans remain literal.
- Raw HTML anchors keep their links and raw table cells retain separators.
- The third-party image load button is exposed as a real control.
- Catalog checkbox keyboard activation no longer double-triggers row actions.

## Verification

- Full source unit and integration suite, production dependency audit, complete
  desktop E2E suite, release tests, and `release:check` pass.
- Six native artifacts are built from one frozen source commit and published
  with a signed SHA-256 list for independent verification.

## 2.0.0 — 2026-11-22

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