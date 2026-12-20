# FrostByte 3.4.0 privacy and feedback

FrostByte 3.4.0 does not collect analytics, automatic diagnostic reports or in-app
feedback. This is an enforced backend boundary, not a default-off checkbox.
Previous diagnostics opt-ins cannot activate collection.

The welcome screen presents bundled V3.0 terms and privacy notices before the
desktop transfer engine starts. Acceptance is saved locally in `privacy.json`.
An update that changes either notice requires review again. Earlier local
acceptance records are retained; settings, credentials, downloads and companion
state are not erased. Declining the notice does not stop an independently
running companion.

## No reporting transport

`src/main/privacy.js` has no reporting endpoint, HTTP transport, counters,
environment collector, report IDs, retry schedule or feedback attachment
generation. Its legacy observation calls are no-ops; operation wrappers return
the operation's own result or error without recording it.

Compatibility APIs fail closed. Attempts to enable diagnostics, prepare
in-app feedback or submit a report return an explanatory error. A disabled
preview returns `report: null`, not a would-be environment report. The main
process has no diagnostics timer.

The old report validators in `src/shared/reports.js` remain for historical
schema compatibility, not for desktop transmission. The legal-version constants
must exactly match `src/shared/legal.json`; an automated test enforces this.
No website reporting service, retention setting or existing server record is
changed by this application update.

## Optional GitHub feedback

The app opens only the exact official GitHub issue URL from
`COMMUNITY_LINKS.feedback` after the user's feedback action. It does not prefill
an issue body or append diagnostics, filenames, logs, credentials or other
application data.

The user decides whether to sign in to GitHub, write an issue and submit it.
Public repository issues may be visible to everyone. The app warns against
including secrets or sensitive data. GitHub handles that browser request under
its own privacy policy; not submitting feedback does not reduce functionality.

Community source is public at
https://github.com/Blackfrost-AI/FrostByte-Community under the owner-approved
November 23 legal revision, terms `frostbyte-terms-2026-11-23-v1`; updates and
pull requests are managed by Blackfrost AI/SI. The privacy notice remains
`frostbyte-privacy-2026-10-12-v1`. FrostByte Community 3.4.0 is licensed under
Apache-2.0; this does not relicense private historical Founders releases,
artifacts or documentation.

## Local state and necessary network requests

“No app collection” does not mean “no local state” or “anonymous networking.”

- Settings, libraries, destinations, transfer records, credentials and interface
  preferences are kept on the appropriate device for the app to work.
- Resource and transfer charts use local readings or information received over
  an approved companion connection. They are not analytics reports to Blackfrost.
- BitTorrent and IPFS exchange identifiers, network addresses and file pieces
  with relevant network participants. Sharing is not anonymous.
- Hugging Face and selected catalog/model services receive requests necessary
  for the feature, including approved credentials where required.
- Approved device discovery and existing WireGuard-overlay checks communicate
  with the selected network. They do not copy WireGuard private keys or change
  VPN routes.
- Optional update checks retrieve release metadata without attaching app
  history or an installation identifier. Hosting infrastructure can still
  process ordinary network metadata. Automatic checks can be disabled.
- External links and websites follow their operators' privacy policies.
  OS-level logs and earlier reports are not erased by installing V3.0.

Review the bundled privacy notice for credentials, retention and connected-device
details. Do not describe the whole application as network-free or anonymous.

## Optional SOCKS5 torrent proxy

Settings → Connection can route only specifically listed local traffic through
an existing SOCKS5 proxy (for example Tor at `127.0.0.1:9050`): local BitTorrent
peer TCP, metadata previews, HTTP(S) trackers, and Hugging Face requests handled
by the app's torrent dispatcher. Remote DNS is used for covered requests.
Covered connections fail rather than using a direct fallback.

- DHT, uTP, LSD and UDP/WebSocket trackers are disabled while the proxy is
  enabled; inbound TCP is loopback-only. Router port mapping (UPnP/NAT-PMP) is
  skipped.
- Remote Spark transfer startup is blocked while the proxy is enabled; existing
  remote activity must be stopped manually.
- Public OpenTrackr announces are off by default and require explicit opt-in.
  Extra tracker changes also require native review.
- Remote Spark companions, local/remote IPFS, Hub, updater traffic, other
  applications, and OS DNS are not proxied. Interface/VPN binding is not in this
  release; this is not a VPN kill switch.
- The proxy operator can observe traffic, and anonymity is not guaranteed.
  Excluded traffic may still expose your IP address. Tor does not accept
  inbound connections; this mode does not provide public inbound reachability.

Proxy changes take effect after restart. Clearing the proxy returns to direct
connections after restart. While restart is pending, existing transfers retain
their previous reviewed policy and new network activity is blocked.

## Verification

`npm run test:privacy` verifies disabled collection for fresh and migrated
profiles, preserved consent history, failure-safe persistence, disabled feedback,
no direct transport, no reporting timer and synchronized legal versions.

`tests/e2e/privacy-feedback.spec.js` covers the actual welcome screen,
persisted acceptance and manual external feedback. The hostile-renderer tests
verify that stale or manipulated calls cannot opt into reporting. The welcome
and ordinary workflow tests run with isolated profiles; production user data
must not be used as a test fixture.

Release testing must cover macOS, live Windows and Linux. Hardened packaged-app
smokes and source-backed workflow tests are separate checks and should be
reported as such.
