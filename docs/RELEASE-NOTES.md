# FrostByte 3.4.0 — Private torrent routing and safer peer discovery

FrostByte 3.4.0 adds optional local SOCKS5 proxy routing for BitTorrent and
Hugging Face requests, faster curated peer discovery, and stricter network
privacy controls. Local discovery, P2P sharing, Hardware-Fit, Safety Passports,
Personal Mesh, and Preservation remain free.

## Added

- Optional SOCKS5 proxy routing through a proxy you run (for example Tor at
  `127.0.0.1:9050`; FrostByte does not bundle Tor or proxy software) for local
  BitTorrent peer connections, metadata previews, HTTP(S) trackers, and HF
  requests, with remote DNS and no direct-connection fallback.
- Loopback-only inbound peer listening, disabled DHT/uTP/LSD and UDP/WebSocket
  trackers in proxy mode, disabled router port mapping, and immediate tracker
  opt-out.
- Explicit reviewed consent for third-party tracker announces; public trackers
  and extra tracker lists are off by default.
- Clear migration and restart-required states so saved and active network
  policies cannot silently disagree.

## Hardened

- Pending SOCKS connections are cancellable through WebTorrent's native peer
  lifecycle; failed proxies never fall back to direct peer connections.
- Proxy URLs with embedded credentials are rejected, and sensitive settings
  backups are recursively redacted.
- Remote Spark transfer startup is blocked while local anonymous routing is
  active, with explicit stop/remove operations still available.
- Hardened network-policy transitions, torrent discovery retirement, Model Share
  and Kubo endpoint ownership, deferred assistant cancellation, UPnP cleanup,
  and live-object add rollback across the desktop, companion, and Hub paths.

## Scope and limitations

Proxy mode covers the local desktop torrent engine, metadata preview, and HF
requests routed by that engine. It does not anonymize remote Spark companions,
IPFS, Hub, updater traffic, other applications, or operating-system DNS. A proxy
operator can observe traffic and destination metadata (such as host, port, and
SNI; payload only when not TLS); anonymity is not guaranteed. Interface/VPN
binding is not included in this release. Proxy changes take effect after
restart; while a restart is pending, existing transfers keep their previously
reviewed policy and new network activity is blocked.

## Verification

- Focused privacy/network/settings/Spark/recovery suites, full desktop tests,
  platform/hub/Python tests, and site tests/typecheck/lint/build pass.
- Packaged macOS, Windows, and Linux artifacts are built from one frozen source
  commit and verified against `SHA256SUMS-3.4.0` and its detached publisher
  signature before the website and legacy updater are updated.

# FrostByte 3.3.4 — Reliability, Security & Integrity Hardening

FrostByte 3.3.4 is a comprehensive hardening release addressing a full review of
the desktop app, companion services, Hub API, cloud backend, website, and release
tooling. It keeps local discovery, P2P sharing, Hardware-Fit, Safety Passports,
Personal Mesh, and Preservation free.

## Fixed

- **Desktop reliability:** repaired store persistence for benchmarks, exports,
  verification, attestation import, and update-feed pinning; restored publisher-key
  binding, local model resolution, folder import, FrostNet publishing, recipe
  detail, retry after cancelled file picks, Spark storage setup, and assistant
  history/path handling.
- **Security & integrity:** fail-closed attestation policy with hash binding,
  Safety Passport unknown/mismatch states, stricter OMS certificate validation,
  companion IPFS integrity gating, symlink and git pathspec confinement in Spark
  hostd, ripgrep option-injection protection, aligned Spark hostd port (8758),
  canonical-base64url JWT revocation, cross-publisher recipe-id protection, and
  hardened post-sign-in redirects.
- **Platform & release tooling:** dynamic version synchronization, signed-macOS
  staging support, legacy-import failure accounting, runtime staging cleanup,
  renewed dependency-audit review, Windows `ipfs://` protocol registration,
  workflow build-receipt steps, and admin, billing, rate-limit, and moderation
  fixes.
- **Tests:** removed the port-8000 test collision, wired previously orphaned test
  files into the suite, replaced weak assertions, and added regression coverage.

## Verification

- Root `npm test`, `platform/functions` tests, Hub/Python shim tests, and site
  tests, typecheck, lint, and build pass.
- Packaged macOS, Windows, and Linux artifacts are built from one frozen source
  commit and verified against `SHA256SUMS-3.3.4` and its detached publisher
  signature before the website is updated.

# FrostByte 3.3.3 — Hardware-Fit Engine, Model Safety Passport, Open-AI Preservation & Team Governance

FrostByte 3.3.3 delivers a major leap for local open-source AI discovery,
cryptographic model safety, swarm preservation, personal mesh pairing, and
open-core team governance — while keeping all public discovery, P2P transfers,
Hardware-Fit, Safety Passports, Personal Mesh, and Preservation 100% free.

## Added

- **Geometry-Aware Hardware-Fit Engine & Multi-Device Router:** Real VRAM and
  Apple Silicon unified GPU working-set detection across macOS, Linux
  (NVIDIA/AMD), and Windows, paired with a pure zero-dependency fit engine
  covering GQA/MQA/MHA/MLA/sliding-window/hybrid-SSM and MoE memory math,
  interactive `4K–128K` context and `FP16 | Q8 | Q4` KV cache selectors, and
  one-click `Best on [Device]` routing.
- **Measured Local `llama-bench` Throughput & Zero-Copy Runner Bridges:**
  Hash-verified bundled `llama-bench` benchmarking in My Models (with
  directory-fingerprint verification caching), zero-copy APFS clone / hardlink
  export to LM Studio, Modelfile registration for Ollama, EXL3/TabbyAPI serve
  recipes, and a drop-in Python `frostbyte-hub` shim.
- **Allowlisted Hugging Face WebSeeds & Canonical Cross-Machine Swarms:**
  Deterministic piece lengths and canonical torrent naming so independent peers
  and IPFS/BitTorrent mirrors converge on one swarm, backed by allowlisted
  `VerifiedHfWebSeed` HTTPS acceleration on pinned revisions.
- **Model Safety Passport & OpenSSF Model Signing (OMS v1.0):** Offline
  verification of OpenSSF Sigstore DSSE bundles (`model.sig`), GGUF Jinja2 chat
  template SSTI detection, streaming Zip64 (>4 GiB PyTorch `.pt`/`.bin`)
  scanning, explicit `.py` (`trust_remote_code`) warnings, and worker-thread
  format scanning so multi-GB scans never stall the UI.
- **Keep Open AI Alive (Preservation Autopilot & Seeder Impact):** Extinction
  Risk & Swarm Health badges (`Rescued · Upstream Gone`, `Endangered`,
  `Vulnerable`, `Healthy`, `Abundant`), configurable Preservation Autopilot
  storage/schedule budgets, non-transferable Seeder Impact stats, and a live
  "Fresh on the Wire" feed.
- **Hash-Pinned Quant Verification & Signed Attestations:** One-click GGUF
  template/BOS-EOS/coherence smoke verification (`frostbyte.attestation.v1`)
  pinned to exact SHA-256 and signed with Ed25519 publisher identities.
- **Zero-Config Personal Mesh Pairing:** Read-only Tailscale tailnet and
  WireGuard endpoint detection with domain-separated Ed25519-signed
  `frostbyte-pair://v1/` invite codes and offline inline SVG QR codes.
- **Open-Core Team Governance & AI Lab Seedbox Kits:** Declarative supply-chain
  governance policies (require OMS, ban pickle/`.py`, SPDX license allowlists,
  private LAN/WireGuard swarms), tamper-evident hash-chained compliance audit
  logs (JSONL/CSV), turnkey AI Lab day-one BitTorrent + IPFS release seedbox
  kits, plus expanded `frostbyte` CLI and `frostbyte-mcp` tools.

## Fixed

- Packaged macOS `llama-runtime.json` resolution in `Contents/Resources`,
  restoring bundled `llama-server` and `llama-bench` in installed builds.
- Hub update-feed Ed25519 key pinning (explicit env pin + TOFU persistence).
- Linux multi-GPU `nvidia-smi` detection loop, FrostNet home `fitHint` badges,
  and CLI/MCP Hugging Face search/info argument signatures.

## Verification

- Full unit and integration suites, Python `frostbyte-hub` shim tests,
  Playwright Electron desktop E2E, packaged native startup/lifecycle smoke,
  production dependency audit, and `release:check` pass.
- Packaged macOS, Windows, and Linux artifacts are built from one frozen source
  commit and verified against `SHA256SUMS-3.3.3` and its detached publisher
  signature before the website is updated.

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