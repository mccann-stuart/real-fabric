# Real Fabric repository instructions

These instructions apply to the entire repository.

## Mission

Build Real Fabric: a conference-stage demonstration in which humans and AI agents speak through independent Media over QUIC tracks while the audience can inspect the transport, relay fan-out, routing changes and failure states.

Optimise for a reliable ten-minute live demonstration, not for a general-purpose conferencing service.

Use UK English in user-facing prose and documentation.

## Sources of truth

1. The current user request.
2. This file.
3. `PRODUCT_SPEC_v1-demo_1.md`.
4. Existing repository conventions and tests.

The product specification is binding except for this explicit override:

- Do not block implementation on publication or relay availability for MOQT draft 20. It is expected to become available during the build.
- Keep all MOQT-version-specific code behind `MoqTransportAdapter` so draft 20 can be inserted or updated without changing room semantics, UI state or audio-pipeline code.
- Do not silently downgrade live audio to another MOQT draft or another transport.
- Do not claim that transport works until a browser-to-relay trace verifies it. Before then, show a specific “relay unavailable” or “draft unavailable” state.
- Draft availability may block transport acceptance testing, but it must not block the frontend, room service, media pipeline, inspector, telemetry or automated tests.

A second explicit override, by user request on 29 December 2026 (“Make production-ready. Remove the demo; keep the pre-flight”):

- The demo is removed. There is no presenter simulation, simulated participant, scripted AI response, Solo presenter mode or demo-script runner, and the entry action reads “Create room”. Do not reintroduce any of them without a new explicit request.
- Where the product specification requires those features — presenter simulation, the scripted responder and the §12 script runner — this override wins. Its other requirements stand.
- The `/preflight` page and the entry pre-flight panel are retained unchanged.
- Nothing shown to a user may be simulated. A participant, a response and a measurement are either real or absent, and an unobservable value still reads “Not exposed”.

If this file and the product specification otherwise conflict, preserve the hard product requirements and ask only when the choice would materially change user-visible behaviour, security or data handling.

## Current implementation truth

As reconciled on 29 December 2026 with the current repository state:

- The React/Vite client, SQLite Durable Object room service, control-plane WebSocket, browser media components, inspector, telemetry and failure registry are implemented with 562 automated tests across 36 files.
- The demo was removed on 29 December 2026. Deleted: Solo presenter mode, simulated participants, the scripted responder, the client `AiDirector`, the demo-script panel and runner, the presenter strip, the `/presenter` route, `Participant.simulated`, `PresenterConfiguration` and `RoomSnapshot.presenter`. Room schema version 6 retires any simulated rows left by an older room in place. The telemetry export moved to an **Export sanitised JSON** button on the inspector's Events tab. Relay-visible namespaces are now `fabric/<room>/<participant>`.
- The room service keeps AI participants as dormant Milestone 3 groundwork: the room creator alone may add or remove an AI, set its pipeline state, administer the floor and AI-to-AI (`assertOwner`, HTTP 403 `owner_only`), and humans keep per-AI “Hears me” and “I hear it” consent. No client surface creates an AI and no AI audio pipeline exists.
- Recent security review hardening is implemented and verified: room-creator authorisation prevents unauthorised AI lifecycle and floor operations (SEC-02), creator-authorised floor grants have connected-AI target checks and expiring turn IDs that reject stale release (SEC-03), public snapshots omit detailed routing choices while authenticated snapshots expose only the viewer's rows and retain anonymous partial-context state (SEC-04), control-plane WebSocket credentials moved from query string to in-message authentication (SEC-05), one active control socket per participant enforced in the Durable Object (SEC-06), client-IP room join rate limiting enforced (SEC-07), streaming request body size capped at 32 KiB (SEC-08), playback deduplication bounded at 100 objects per group (SEC-09), receive-side media bursts bounded at the jitter buffer, drain tick and decoder queue (SEC-10), deferred DDL schema migrations prevent unknown room probes from allocating persistent SQLite Durable Object state (SEC-11), explicit capture capability checks prevent narrow or unsupported read-only clients from initiating microphone capture (SEC-12), and activity recency comes from listener-observed audio objects rather than client reports to shared state (SEC-13).
- SEC-03 application floor integrity is remediated. Each grant has a 30-second SQLite-backed turn ID, the alarm promotes a connected waiter when a turn expires, and cancellation of a queued AI cannot release the holder. Milestone 3 still needs authenticated AI-worker authority and live publication enforcement.
- The inspector's Objects and Latency tabs expose session-local object counts, rates, sizes, IDs and arrival ages; capture, codec callback, MOQT request, receiver-hold and output timings; and optional WebTransport RTT statistics where the browser implements `getStats()`. They compare complete exposed measurements with specification-defined budgets or targets, identify diagnostic-only or partial figures as `Reported · no gate`, and keep acoustic loopback acceptance `Not exposed` until it actually runs.
- As of 3 October 2026, the inspector's recent object rates use live-interval counter deltas and reset their baseline after each transport reconnection. The sanitised telemetry export includes bounded numeric object-rate samples with actual intervals and connection numbers for benchmarking. A missed interval or reconnect remains `Not exposed` until a complete new interval is observed; this is not a measured capacity or acoustic acceptance claim.
- The subscription graph has an expandable participant table showing actual publication, accepted subscriptions and the viewer's AI consent state, with missing routing shown as `Not exposed`. Microphone meters appear only when a measurement exists.
- `wrangler.jsonc` pins MOQT draft 18, configures `https://draft-18.cloudflare.mediaoverquic.com`, and retains `MOQT_TRANSPORT_VERIFIED=true` per explicit user instruction, with `MOQ_ROUTING_ENFORCEMENT=cooperative` and `MOQ_DISCOVERY=unknown`.
- `MOQT_TRANSPORT_TRACE_DRAFT=16` names the draft the recorded Gate 1 trace was taken on. `recordedTransportTrace` (`src/worker/env.ts`) carries the claim only while the flag is set and that draft equals `MOQT_DRAFT`, so with draft 18 pinned nothing is claimed: `/api/health` returns `transportVerified: false` with `transportTraceDraft: "16"`, room snapshots carry `traceVerified: false` and `traceDraft: "16"`, and the inspector's Gate 1 row reads “Not recorded on draft 18 — the trace on file was taken on draft 16…”. The flag gates the claim, never the attempt; transport is still attempted live. Move the variable only when a trace on the pinned draft has been recorded.
- `moqtail@0.13.0` frames draft 18 (`moqt-18`). `MoqTransportAdapter` attempts draft-18 transport with provisioned token in URL path, validates draft-18 unified `SETUP` messages, uses `PUBLISH` directly, and answers permitted peer-pushed publications on their bidirectional request stream with `REQUEST_OK` (or `REQUEST_ERROR` on opt-out/duplicate) before routing their object streams through the ordinary subscription path. A pnpm patch (`patches/moqtail@0.13.0.patch`) preserves the caught MOQtail control-stream termination cause, lets the adapter answer incoming `PUBLISH` request streams, resets peer-pushed and explicit subscription request streams on unsubscribe, retires cancelled track aliases, closes cancelled receiver streams, ignores late objects for retired aliases, and closes WebTransport before reporting unexpected session termination.
- The recorded Gate 1 browser-to-relay trace (`reports/gate1-transport-trace.json` and NetLog `reports/gate1-transport.netlog`) was captured against `draft-16.cloudflare.mediaoverquic.com` on 10 September 2026. No packet and frame trace has been recorded on draft 18, and alias recovery and stream-reset behaviour remain unverified there.
- Live draft-18 fan-out was exercised on 29 December 2026 with `pnpm trace:fanout` (`scripts/verify-fanout.mjs`): real headless Chrome tabs, each running `MoqTransportAdapter` against the production Worker's credential and `draft-18.cloudflare.mediaoverquic.com`. Sessions negotiated `moqt-18`, `SUBSCRIBE_NAMESPACE` and `PUBLISH` were accepted, and every listener-to-publisher edge carried every object once and in order: 6 participants for 30 s (30 edges, 37,751 objects, median 24 ms, slowest object 77 ms) and 20 participants for 20 s (380 edges, 340,169 objects, median 55 ms, slowest object 271 ms, gaps over 100 ms on 362 edges). Objects were synthetic and Opus-sized, all tabs ran on one machine and no NetLog was captured, so this is functional delivery evidence only: not a Gate 1 trace for draft 18, not acoustic, and not a capacity measurement. The 20-participant median exceeded the §9.3 40 ms network budget in that single-machine run. Evidence files under `reports/` are git-ignored.
- Those runs found that the draft-18 relay refuses a subscription to a track nobody publishes yet with code 16 and the reason `no publisher`, and sent no namespace announcement and no pushed `PUBLISH` when a publisher later started. The client used to match the reason text `Track not found` and stop retrying, which left anyone who started audio first unable to hear anyone who started later. `isTrackNotFoundError` now decides on the code alone, and a wanted track whose publisher is absent is checked after 500 ms, 1 s and 2 s and then for as long as it is wanted. Steady checks are not logged; the eventual subscription is. This supersedes the specification's “stop automatically” wording for these retries.
- Publication starts are announced over the room control channel (FR7 `control_channel` discovery, alongside whatever the relay does). Once `PUBLISH` is accepted the publisher posts to `POST /api/rooms/:code/publication`; the Durable Object authenticates the participant, allows one announcement per participant per second, stores nothing and broadcasts `{ type: "publication_started", participantId, at }`. A listener treats the event as a prompt to send `SUBSCRIBE` at once: the relay's answer, never the announcement, decides whether a track exists or is shown as subscribed, and an announced track the relay still refuses restarts the quick 500 ms, 1 s, 2 s schedule. In the modelled call, with a 40 ms announcement delay, a late starter is heard within three 20 ms frames of starting, where the periodic check alone took up to two seconds. This is control-plane discovery only and carries no audio.
- While a listener's control channel is authenticated, its periodic check for an unpublished track doubles from 2 s (4 s, 8 s, 16 s) to a 30-second backstop (`SUBSCRIPTION_BACKSTOP_RETRY_MS`); with the channel down it returns to every 2 s (`SUBSCRIPTION_STEADY_RETRY_MS`), and every waiting track is checked again when the channel is restored. By arithmetic, 20 people with 10 not publishing settle at about 6 refused requests a second in total instead of about 95. Residuals: the checks still never stop; a publisher running a bundle from before this change sends no announcement and is found only at the backstop, up to 30 seconds late; an announcement lost in transit has the same cost; and none of this has been run against the live relay or measured against its limits.
- Provisioned relay-token handling is implemented, but it has a known P1: unauthenticated room creation and open room joining return any locally current configured `MOQ_RELAY_TOKEN` to the browser. The credential grants publish and subscribe across the whole relay and can be reused outside the room service until expiry or revocation.
- The Worker rejects malformed relay JWTs and JWTs whose `exp` claim has passed before returning them to a browser, and `/api/health` exposes only the resulting non-secret status. This is a fail-closed availability check, not signature verification or a fix for the relay-wide credential scope. On 29 December 2026 the production Worker reported a current credential and the draft-18 relay accepted sessions made with it; whether the relay keeps honouring it is not monitored.
- Cloudflare's current V1 MoQ token API presents no compatible complete fix: tokens apply to an entire relay and constrain only `publish` and `subscribe`; labels do not enforce room, namespace, track or participant scope, and each relay accepts at most ten registered tokens. Unique short-lived per-client tokens improve expiry and revocation but do not close the P1 and conflict with open membership at the provider limit. A distinct relay per room isolates rooms but still does not enforce participant namespaces.
- Treat the shared credential disclosure as unresolved, not as an accepted production risk or a passed Gate 1 control. Do not claim tenant isolation or credential-enforced routing, and do not describe application-signed claims, token labels, client checks or coarse per-client relay tokens as a fix. Keep code unchanged until a relay credential model can enforce room and participant scope without adding a participant cap, unless a later explicit user request changes that decision.
- `/api/health` is throttled independently from room creation and joining to 120 requests per client IP per rolling minute, with a 60-second Retry-After on HTTP 429. Tests cover shared-IP pre-flight visits during a 20-person entry flow, IP isolation, window expiry and absence of room-state allocation by rate counters.
- `NetworkProbe` implements a relay reachability check alongside `/api/health` without exchanging MOQT messages, forwarding the adapter-supplied WebTransport subprotocol list (e.g. `["moqt-18"]`) required by the draft-18 opening handshake.
- Dynamic device tracking, packet-loss concealment, bounded recovery and silence-gated drift correction are implemented and unit-tested, but lack live acoustic acceptance. Receive-side capacity accounting now uses per-window underrun deltas only for active tracks, excluding prebuffering, explicit DTX silence and inactive tracks; a one-remote resubscription regression covers the former eight-second capacity loop. Drift estimation uses a robust long window against the AudioContext output clock, resets on discontinuities and resubscription, applies correction in the worklet's actual consumption direction, rate-limits drift events, and clears an uncorrectable-drift warning only after a buffer rebuild and sustained convergence.
- Playout delay is bounded per track. The jitter buffer no longer counts a frame still maturing as an underrun, which used to ratchet its target upwards on a healthy path. When audio queued for playout plus frames ready to play exceeds 200 ms, `TrackPlayer` drops to the newest frame, flushes the worklet queue, counts every dropped frame as late and raises `audio_behind` (skip to live). Frames the publisher marked as not speaking are consumed unplayed while a track is behind, handing delay back in a pause; the inspector reports them as **Silence trimmed to catch up**. Decoder output submitted before a flush is discarded. `test/audio-fanout.test.ts` runs whole calls through the real `RoomSession`, framing, jitter buffer and `TrackPlayer` against a modelled relay and clock, covering the §9.1 composition, a 20-person mesh, late starters, leavers, consent and stalled or jittery paths. Below the 200 ms threshold a track with more than 30 ms queued for playout is played slightly fast, tapering in with the excess to at most 3 % once the excess reaches 60 ms (`MAXIMUM_CATCH_UP_RATIO`, about 30 ms recovered per second of speech), so delay left by a stall is won back while the speaker keeps talking; the modelled 150 ms stall returns to its earlier latency without a flush or a dropped frame. The inspector reports the total as **Delay recovered by faster playout** and logs when a track runs 2 % or more fast. The rate change is the worklet's existing resampling ratio, so it raises pitch by the same fraction. Beyond 200 ms the catch-up is still an audible cut. All of this is deterministic logic evidence: the 3 % ceiling, the pitch shift, the cut and their effect on the 300 ms barge-in budget have not been heard on real hardware, and none of it has acoustic acceptance.
- Entry validation presents a room-code error once beside its field, links it with aria-errormessage and clears stale feedback on code edits. Non-field errors retain the general alert, and Enter-key create/join behaviour is preserved.
- Room entry establishes membership and the control plane without starting audio. **Start audio** and **Resume audio** initiate capture, AudioContext activation and MOQT from a user action. Permission denial or missing hardware falls back visibly to listen-only. Background, lock, page-hide, Audio Session interruption or an already-running AudioContext suspension tears audio down into `resume_required`; capture never restarts automatically. Capture is shown separately from relay-accepted publication; `publishing`, the inspector uplink and the publish event begin only after `PUBLISH_OK`, and a refusal stops capture while retaining its exact code and reason across a same-tab reload.
- First room mount uses the create/join response already received on entry, without a second join request. A later mount re-presents the stored token to reclaim identity and routing inside the 60-second window; a 20-person single-IP entry flow is covered without a 429.
- Stored-session handling is keyed on the normalised room code across store, load and clear, so the three helpers cannot disagree about an entry. A real page hide refreshes `storedAt` when the server's 60-second reclaim window begins. `loadSession` enforces `REJOIN_WINDOW_MS` client-side and fails closed: a session past the window, or one carrying no usable `storedAt`, is refused rather than reloaded into a rejoin the room service would reject. The room service remains authoritative for reclaim.
- The sanitised telemetry export admits an allow-list of fields (`at`, `type`, `participantId`, `trackId`, `value`) rather than excluding named ones, and filters again on export. Free-text values are refused, so a nested or unlisted payload cannot carry a display name, device label or transcript into a report (AC-14).
- Aggregated receive-side counters distinguish absence from zero: with no track subscribed the count is a true `0`, but with tracks subscribed and none of them reporting, `lateDrops`, `cancelledDrops`, `concealedFrames` and `comfortNoiseFrames` read `Not exposed` rather than summing unobserved values to a confident `0` (H15).
- Human clients default to being interested in every other permitted real-party audio track and expose local subscribe/unsubscribe controls. A namespace-pushed track is accepted by default; an explicit listening opt-out answers `UNINTERESTED`. A code-16 refusal means the publisher has not started; it is retried on the schedule above, and a room-service publication announcement, a MOQT namespace announcement or an accepted pushed publication retries immediately. Any other refusal pauses automatic retries until the listener toggles the control. Accepted subscriptions alone appear in the inspector graph.
- A bounded `UniversalAudioCaptureAdapter` retains `MediaStreamTrackProcessor` as the preferred Chrome path and adds an exact-frame AudioWorklet path. WebKit exposes no `MediaStreamTrackProcessor`, so the macOS Safari, iPhone Safari and Chrome for iOS candidates all take the AudioWorklet path. Path selection and framing are unit-tested, but that path has not passed real-browser or acoustic parity, so it keeps those candidates provisional rather than expanding H3 support.
- There is no live recognition, model, synthesis or AI-worker transport pipeline, and nothing scripted stands in for one.
- H3 now requires a documented matrix of all supported browser, OS and major-version combinations. The client recognises provisional Chrome 141+ on macOS, top-level Safari 27+ on macOS, top-level Safari 27+ on the iOS 27 iPhone target and top-level Chrome for iOS 141+ on that target; all four still require their applicable real-browser acceptance evidence. Safari deliberately freezes the iPhone OS user-agent token at an iOS 18 value, so the client uses `Version/` or `CriOS/` only to identify the admitted top-level browser and then requires concrete secure-context, WebTransport, Opus encoder/decoder, AudioWorklet capture and playout probes. The frozen OS token is informational and never vetoes passing capability evidence. The macOS Safari pin likewise names a browser major only because the `Mac OS X 10_15_7` token is frozen; iPadOS desktop mode is separated from macOS by `navigator.maxTouchPoints` and stays read-only. Firefox, Edge and Opera on iOS, embedded web views and installed Home Screen mode remain read-only.
- The 15 October PR review retained accessible entry, pre-flight and routing controls; indexed viewer-specific graph consent and partial-context lookups; preserved unchanged listener-observed activity references; and stopped repeated reads of depleted worklet tracks within a render quantum. Deterministic mixer tests cover depletion/refill, output and underrun accounting. These local checks establish correctness, not measured browser capacity or acoustic acceptance.
- `scripts/verify-transport.mjs` no longer prints any part of the relay credential and no longer writes an unredacted NetLog. Chrome writes its NetLog to a named pipe (mode 600) and is driven over `--remote-debugging-pipe`; `scripts/netlog-redaction.mjs` replaces the credential in its plain, URL-encoded, JSON-escaped and three base64 byte-dump alignments as the log streams to disk, the written trace is re-read and deleted if the credential survives or was never seen, the report is redacted the same way and the temporary browser profile is scanned. The script refuses to capture if the pipe cannot be created. Verified with a stand-in credential against an unreachable local endpoint only: it has not been run against the relay, records no alias recovery or stream reset, and an encoding other than those listed would not be recognised.
- A missing built file is a 404, not the page. `/assets/*` and `/audio/*` are in `run_worker_first`, and `serveStaticAsset` (`src/worker/assets.ts`) answers a request under those prefixes that Static Assets resolved to the HTML fallback with `404`, `cache-control: no-store` and a `static_asset_missing` log line; application routes still receive the page. `index.html` carries a notice inside `#root`, revealed by CSS after six seconds if the application has not replaced it, so a bundle that fails to load is a stated failure and not a blank page. This does not remove the few seconds during a deployment in which a location still on the previous version cannot serve the new bundle; Cloudflare documents that version skew, but the cause of the window observed on 29 December 2026 was not established. Locations still running the version before this change answer with the page until they update.
- A merge to `main` deploys through Cloudflare's build. `.github/workflows/ci.yml` runs lint, type-check, tests, build and the deploy dry-run on every pull request and push to `main`, and `scripts/workers-build.mjs` (the `WORKERS_CI=1` install hook) now runs lint and the tests before the build, so a failure stops the deploy phase. On the pull request that introduced them the workflow passed on GitHub and the Workers Builds check passed for the same commit; that build's log was not read to confirm its lint and test steps ran. The workflow blocks a merge only once branch protection requires its check, which is a repository setting that has not been changed.
- “Headphones required” stays visible in the room at 900 px and below, on its own row of the top bar, including for the iPhone candidates that can publish.
- Unit tests do not satisfy the acoustic latency, measured-capacity, audible ten-minute or two-clean-run acceptance gates. Gate 1 transport acceptance was satisfied on draft 16 by the live browser-to-relay packet and frame trace; it is not satisfied on draft 18, the draft in use.

Keep this snapshot current when implementation status changes. Never convert an implemented component or a passing unit test into a claim that a live acceptance boundary has passed.

## Next steps and vision statements

Unachieved gates, deferred capabilities and forward-looking protocol milestones are tracked here:

1. **Gate 1 transport acceptance (Completed on draft 16, 10 September 2026):** Passed with reproducible browser-to-relay packet and frame trace over WebTransport and HTTP/3/QUIC proving live MOQT negotiation, publication and subscription with 0.0% loss (`reports/gate1-transport-trace.json` and `reports/gate1-transport.netlog`). `MOQT_TRANSPORT_VERIFIED=true` is retained with `MOQT_TRANSPORT_TRACE_DRAFT=16`, so the product claims nothing for draft 18 until item 9 is done.
2. **MOQT draft 20 migration (Next step):** Update `moqtail` dependency and Worker endpoint configuration when draft 20 becomes available, without changing room semantics, client state or audio pipeline abstractions.
3. **Tenant- and participant-scoped relay authorization (Vision statement):** Remediate the P1 shared credential disclosure by adopting a least-privilege token model that enforces room and participant namespaces at the relay boundary without participant count caps.
4. **Gate 2 acoustic acceptance (Vision target):** Run acoustic loopback latency validation (§9.4) and a continuous ten-minute reference composition run on reference hardware without drift or buffer overflow (H13).
5. **Measured capacity benchmark (Next step):** Benchmark degradation ladder triggers on target reference hardware to establish empirical participant capacity (§9.2, H7).
6. **Milestone 3 — AI orchestration and floor authority (Next step):** Bind the Durable Object floor to authenticated AI workers and real publication, add publishable AI audio tracks carrying labelled synthetic voice, publisher-side barge-in cancellation markers, and live speech pipeline interfaces (§11.4).
7. **Milestone 4 — Venue network validation (Vision target):** Complete two full clean runs of the §12 sequence on a venue network or mobile hotspot (H16). The on-screen script runner and simulated cast were removed on 29 December 2026, so a run is a real call with real participants.
8. **Physical mobile acceptance (Next step):** Execute the full browser acceptance suite on physical iPhone hardware for top-level Safari 27+ and Chrome for iOS 141+ under iOS 27.
9. **Draft-18 transport trace (Next step):** Record a packet and frame trace against the draft-18 relay, including alias recovery and stream reset, so the Gate 1 claim rests on the draft in use, then set `MOQT_TRANSPORT_TRACE_DRAFT` to match. `scripts/verify-transport.mjs` now redacts the credential before the trace reaches disk, but that has been exercised with a stand-in credential only: confirm the redaction count and the clean re-read on the first real run, and extend the script to exercise alias recovery and stream reset.
10. **Late-starter pickup on the live relay (Next step):** The room service now announces a publication start over the control channel. Measure the pickup with `pnpm trace:fanout` or a real call once deployed, including how long the relay takes to serve a track it has just accepted, and establish what request rate the relay tolerates from the remaining backstop checks. Relay-side discovery would still be better: the adapter deliberately sends `PUBLISH` without `PUBLISH_NAMESPACE`, and whether the draft-18 relay now accepts a namespace declaration after `PUBLISH` is untested.
11. **Acoustic validation of the playout bound (Next step):** Listen to skip-to-live, silence trimming and the faster-playout catch-up (its 3 % ceiling and pitch shift) on reference hardware under real jitter, check barge-in against the 300 ms budget while a track is behind, and tune or remove them on that evidence.
12. **Make the test gate binding (Next step):** Require the CI check on `main` through branch protection, and read a Workers Builds log to confirm its lint and test steps run. Until then a merge can still deploy without the check.

## Product invariants

- Live audio uses MOQT objects over WebTransport, HTTP/3 and QUIC through a real MoQ relay. There is no WebRTC or WebSocket audio fallback.
- Each human and AI publishes one independent audio track. The relay and room service never mix audio.
- Membership is open and has no configured participant cap. Degrade visibly when measured client capacity is exceeded; never reject a join to preserve performance.
- Any composition with at least one human is valid.
- Headphones are required and must be stated before joining and in the room.
- Each AI has its own address and speaks only when addressed.
- No AI subscribes to another AI by default.
- Each human independently controls, per AI, “Hears me” and “I hear it”. Subscription changes must be visible in the inspector.
- Label inbound AI routing as enforced only when relay credentials enforce it. Otherwise label it cooperative.
- Barge-in must stop the addressed AI audibly within 300 ms, including queued receiver objects.
- Reload within 60 seconds reclaims identity and routing without duplicate playback.
- Unobservable measurements read “Not exposed”, never zero.
- Every specified failure has a distinct, non-silent state. Never hide a protocol failure.
- No audio or transcript content is retained.

## v1 boundaries

Video, screen sharing, recording, captions, dial-in, accounts, moderation, WebRTC comparison, general mobile publishing outside the named foreground iPhone Safari and Chrome for iOS candidates, or production-readiness claims will come later.

There is no presenter simulation. Simulated participants, scripted AI responses and synthetic measurements must never appear in the product, labelled or otherwise.

## Architecture

### Web application

- Use React, TypeScript and Vite.
- Keep `App` as composition glue. Put feature behaviour in focused components, hooks and modules.
- Keep interactive text and controls code-native.
- Model capability, transport and participant states explicitly; avoid booleans whose meaning changes by screen.
- Use local optimistic state only when the server or transport remains authoritative and reconciliation is defined.

### Cloudflare Worker

- Serve the built frontend through Workers Static Assets.
- Use one Durable Object per room for strongly consistent membership, routing and rejoin state.
- Use SQLite-backed Durable Object storage for critical room state. In-memory state is a cache only.
- Use RPC methods for ordinary Durable Object operations. Use a Durable Object `fetch` handler only where the WebSocket upgrade requires it.
- WebSockets may carry control-plane membership or discovery events only. They must never carry audio.
- Generate binding types with `wrangler types`; do not hand-write a duplicate `Env` interface.
- Use `crypto.randomUUID()` or `crypto.getRandomValues()` for identifiers and tokens.
- Await every promise or pass deliberate post-response work to `ctx.waitUntil()`.
- Keep request-specific state out of module globals.
- Emit structured logs with stable room, participant, request and correlation IDs. Never log display names, tokens, transcript text, device labels or audio.

### MOQT boundary

`MoqTransportAdapter` is the only module allowed to contain draft constants, wire-message encoding, draft-specific state transitions or client-library compatibility shims.

It exposes:

```text
connect(endpoint, credential, draft)
publish(track, object)
subscribe(track, startPosition)
subscribeNamespace(namespace)
unsubscribe(track)
sessionStats()
close(reason)
```

The UI, room service, telemetry and audio pipeline depend on this interface, not directly on a MOQT library.

Treat the current `moqtail` dependency as draft-sensitive. Keep imports local to the adapter and pin its exact version. Re-evaluate interoperability when draft 20 is published.

### Audio pipeline

- Capture mono voice with echo cancellation, noise suppression and automatic gain where supported.
- Encode Opus at 48 kHz, 32 kbit/s and 20 ms frames.
- Use DTX when the chosen browser encoder exposes it; otherwise report it as unavailable rather than pretending it is enabled.
- Use one bounded adaptive jitter buffer per subscribed track.
- Sum decoded tracks only in the listener’s AudioWorklet against one output clock.
- Drop stale objects, count the drop and keep latency bounded.
- Close capture, encoders, decoders, worklets, publications and subscriptions on leave.

## User experience

Use the design references in `design/concepts/` as the visual direction:

- graphite-black background;
- near-white type;
- cyan for transport and subscriptions;
- coral for live audio and publication;
- green for passing state and amber for degradation or reconnection;
- precise rails, square status lights, minimal radius and restrained shadows;
- editorial sans-serif for content and monospace for protocol data.

Avoid decorative card grids, bento layouts, neon glow, purple gradients, fake metrics, avatars, stock imagery and generic dashboard chrome.

The desktop room keeps the participant surface primary and the protocol inspector persistently visible. Narrow screens remain read-only except for the qualifying top-level iPhone candidates — Safari 27+ and Chrome for iOS 141+, both on iOS 27+ — which restore routing, inspector and foreground Start/Resume controls while remaining provisionally labelled until physical-device acceptance.

Preserve these entry strings unless the product specification changes:

- “People and AIs speaking over Media over QUIC.”
- “Headphones required”
- “Create room”
- “Join room”
- “Run pre-flight only”

## Security and privacy

- Share links contain only a non-guessable room join code, never relay credentials.
- Mint short-lived, least-privilege relay credentials server-side.
- The current Cloudflare relay cannot enforce the required room and participant scope. Preserve the P1 disclosure warning above until a real relay-boundary fix is implemented and verified; token rotation alone is not remediation.
- Keep Cloudflare account tokens and relay secrets in Worker secrets, never source, configuration or client bundles.
- Use opaque relay-visible room and participant identifiers.
- Store only the minimum ephemeral room state required for rejoin and routing.
- Sanitised telemetry exports must exclude audio, transcripts, credentials, display names and microphone device labels.
- Rate-limit room creation and credential minting. Hard-stop rooms at 20 minutes and terminate their AI pipelines.

## Repository and dependency discipline

- Use pnpm and honour the committed lockfile and `packageManager` field.
- Prefer platform APIs and existing dependencies. Ask before introducing an additional production dependency unless it is required to implement the requested behaviour.
- Keep protocol packages exactly pinned because MOQT APIs are draft-sensitive.
- Do not perform unrelated refactors, dependency upgrades or formatting churn.
- Preserve unrelated user files and changes, including untracked specifications.
- Never commit secrets, generated local state, `.DS_Store`, `.dev.vars`, build output or `node_modules`.

### OneDrive dependency storage

The canonical checkout and Git metadata are stored in OneDrive, and linked Codex worktrees may live elsewhere. For every checkout or worktree, `node_modules` must remain physically outside both the repository and OneDrive.

- The only approved physical dependency directory for this checkout is `/Users/mccannstuart/.node_modules`.
- The repository path `node_modules` must be a symbolic link to that directory. Never replace it with a physical directory.
- Before running a tool that reads dependencies, verify both `test -L node_modules` and `test "$(readlink node_modules)" = "/Users/mccannstuart/.node_modules"`.
- If the external directory exists but the repository link is absent, recreate the link with `ln -s /Users/mccannstuart/.node_modules node_modules`.
- If `node_modules` is a physical directory, or the external target already contains different data, stop and inspect both locations. Do not merge, delete or overwrite either location without explicit user approval.
- Use the repository-pinned pnpm 11.22.0 and committed `pnpm-lock.yaml`. After verifying the symlink, install with `pnpm install --frozen-lockfile --modules-dir /Users/mccannstuart/.node_modules`; the explicit modules directory is required because plain `pnpm install` refuses to reify a symlink target outside the project root.
- Never run `npm install` in this repository. npm 11 removes a symlinked top-level `node_modules`, and this project is pnpm-managed.
- After any dependency-changing pnpm command using the explicit `--modules-dir` target, re-run both symlink checks and confirm `realpath node_modules` is `/Users/mccannstuart/.node_modules` before continuing.

## GitHub and Git operations

- The canonical repository is [mccann-stuart/real-fabric](https://github.com/mccann-stuart/real-fabric).
- Keep `origin` set to `https://github.com/mccann-stuart/real-fabric.git`. Confirm the remote, current branch and working tree before changing files or contacting GitHub.
- Treat `main` as the integration branch. For implementation work, create a focused `codex/<short-scope>` branch unless the user explicitly requests a different branch or a direct `main` update.
- Before starting a branch, fetch `origin` and base it on the current `origin/main`. Use fast-forward updates where possible.
- Preserve all unrelated tracked and untracked user work. Never use broad clean-up, destructive checkout, hard reset or history rewriting to make the tree look clean.
- Keep commits focused and use short imperative commit messages. Do not mix generated files, product changes and unrelated formatting in one commit.
- Before committing or pushing, inspect the complete diff, run `git diff --check`, run the relevant verification commands, confirm no secrets or local artefacts are included, and confirm the tested commit is the commit being pushed.
- Push the feature branch to `origin`; do not force-push, amend, rebase, squash, merge, delete branches or update `main` unless the user explicitly authorises that operation.
- Do not create or merge a pull request merely because a branch exists. When a pull request is requested, report its URL, exact head commit, checks and merge state.
- Treat GitHub checks and Cloudflare deployment checks as separate gates. A successful Cloudflare build does not prove tests, lint, type checks or security checks passed.

## Cloudflare operations

- The canonical production dashboard is [Cloudflare Worker `real-fabric` — production](https://dash.cloudflare.com/2e3895c5eec3a37afbe1e4df68e4be28/workers/services/view/real-fabric/production).
- The exact production target is account `2e3895c5eec3a37afbe1e4df68e4be28`, Worker `real-fabric`, environment `production`. Resolve and re-check all three before any write.
- `wrangler.jsonc` is the source of truth for Worker configuration.
- Use today’s compatibility date for a new project and enable `nodejs_compat`.
- Enable structured logs and sampled traces before production deployment.
- Run `wrangler types` after binding changes and validate against Wrangler’s bundled schema.
- Before a deploy, run `wrangler whoami` and confirm it is authenticated to the expected account. Do not continue from an unexpected account or target.
- Before a production deploy, record the current deployment/version identifier and inspect existing bindings, routes, custom domains, compatibility settings, secrets by name only, and observability configuration. Never print secret values.
- Run the full relevant test, lint, type-check and build gates plus `wrangler deploy --dry-run`. Review the generated upload and confirm it targets only `real-fabric`.
- Do not assume a GitHub push deployed production. Do not assume a successful deployment updated GitHub. Reconcile and verify both surfaces independently.
- Do not edit production code in the Cloudflare dashboard when the repository can be updated. If an explicitly authorised emergency dashboard edit is unavoidable, immediately reconcile the exact change back into Git so the dashboard does not become a hidden source fork.
- Do not create relays, set or rotate secrets, enable public routes, attach domains, deploy, roll back, migrate or otherwise alter production infrastructure without explicit user authority for that exact action.
- An authorised production deploy uses the repository’s pinned Wrangler version and deploy script. Do not deploy from a globally installed version when the project version is available.
- After deployment, verify the new deployment/version ID, configured routes or `workers.dev` exposure, the live health and application endpoints, relevant browser behaviour and Workers logs. Report the exact boundary verified; a dashboard “success” state alone is insufficient.
- If verification fails, stop further rollout actions, preserve the failed deployment evidence and recommend the safest versioned rollback. Do not roll back automatically without authority.

## Verification

Use the narrowest useful checks during development and the complete set before handoff:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm deploy:dry-run
```

Also verify in a real browser:

- desktop entry and pre-flight;
- create, join, leave and 60-second rejoin;
- per-AI routing controls and inspector edge changes;
- unsupported-browser and relay-unavailable states;
- microphone permission denial and no-input-device states;
- desktop, qualifying iPhone and other narrow read-only layouts;
- no WebRTC or WebSocket audio path in code or network traffic.

The current `/preflight` page separates required WebTransport reliability, Opus encoder and decoder, capture, playout and microphone gates from optional Audio Session, wake lock, DTX and congestion-control diagnostics. It runs a UDP-capable WebTransport reachability probe (forwarding the adapter-supplied draft subprotocol list for the opening handshake without exchanging MOQT messages), but no live result may be recorded as passed until a real browser completes it successfully.

`pnpm check` runs the five commands above locally; `.github/workflows/ci.yml` runs the same five on pull requests and pushes to `main`, and the Workers Builds install hook runs lint, tests and build before a deploy.

When a live draft-20 relay exists, the release gate additionally requires a reproducible trace proving MOQT over WebTransport and HTTP/3/QUIC, plus the product specification’s ten-minute reference-composition run and complete demo script twice.

Do not claim a check passed unless it ran and passed. If draft-20 availability prevents a live check, report that precise residual risk while continuing all independent work.

## Definition of done

A change is done only when it is scoped, tested, self-reviewed, documented where behaviour changed, truthful about unavailable transport data, and free of unrelated file changes or secrets.
