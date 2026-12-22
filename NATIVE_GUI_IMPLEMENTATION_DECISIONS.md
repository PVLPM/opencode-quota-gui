# Native GUI implementation decisions

This log records material implementation decisions against the owner-approved
`docs/research/native-gui-migration-architecture.md` baseline. The research
report is intentionally ignored and remains unchanged.

The Electron GUI these entries describe was dropped after v1.4.0: `src/native`,
`vite.native.config.mjs`, `build:gui` and `dist/gui-experimental.cjs` no longer
exist. The Desktop GUI now ships as the Psychoscript plugin folder
`dist/gui-psychoscript` (`plugin.toml`, `init.js` and its bundled icons), built
by `vite.psychoscript.config.mjs` and reached through the same
`./gui-experimental` export. D07, D14 and D17 below remain as the record of the
decisions that led there, not as a description of the current tree.

## D17 — Drop the Web surface in v1.5.0

Stage: 1.5.0 release
Status: withdrawn by the owner on 2026-12-22. The browser dashboard stays as it
is, as a fallback for users who have trouble with the new Desktop client. The
text below records the original decision
Problem: The browser dashboard is carried alongside the Native panel. What does
that second surface cost to hold at the same standard as the first?
Evidence: The UI is not duplicated. `src/native` imports `src/ui` 41 times,
including `productCss from "../ui/styles.css?inline"`, so one component or
stylesheet change serves both surfaces. The cost is everything around it: a
second transport (`src/gui/server.ts`, `src/gui/dashboard-errors.ts`, SSE
routes); a second build target (`vite.ui.config.mjs` beside
`vite.native.config.mjs`); a versioned two-surface contract
(`DASHBOARD_CONTRACT_VERSION` in `src/contracts/dashboard.ts`) plus the
stale-page warning in `src/ui/components/build-info.tsx`, a class of bug the
Native surface cannot have because a browser bundle can outlive the server that
served it; a configuration policy of its own (`dashboard.enabled` with D14's
host-version default, the fixed `dashboard.port`, loopback only) covered by
`tests/lib.dashboard-web-policy.test.ts`; dedicated suites
(`gui.server.privacy`, `gui.server.routes`, `gui.server.security`, `gui.sse`);
a divergent CSP, where `font-src 'self'` blocks the KaTeX inline font and
produces a console error in the browser only; and doubled geometry probing,
because the Chromium probes run `variants = ["native", "browser"]` - the range
control alone renders 2 variants x 2 kinds x 23 widths = 92 panels per run.
Options considered: Keep both surfaces (status quo); keep the surface but stop
asserting the browser variant (cheaper, but then nothing holds it to the
contract); drop the surface in v1.5.0 (chosen).
Decision: v1.5.0 removes the browser dashboard. Until then v1.4.0 ships it
unchanged: D04's opt-in transport and D14's version-gated default stay in force
for 1.4.0, and nothing in 1.4.0 changes because of this entry.
Why: The surface is cheap to code and expensive to hold to the same standard.
Most of the v1.4.0 gate failures were layout assertions that had to hold on a
host font we cannot measure, and every one of them was asserted twice.
Trade-offs: The browser dashboard is the only UI on hosts that cannot open the
Native panel - precisely the range D14's default exists to serve - so dropping
it raises the minimum host to the Desktop version that ships the Native panel.
D14 states 2.2.0 and the README states 2.2.1; that inconsistency must be settled
before a release note names a floor. It also removes the only way to look at the
product in an ordinary browser.
Product impact: After v1.5.0 there is no browser surface. The README fallback
section, the web-dashboard configuration chapter, the installer and Settings
copy for `dashboard.enabled`, and the browser troubleshooting paths retire with
it.
Compatibility impact: Supersedes D04 and D14 from v1.5.0.
Test evidence: Not implemented yet. The 1.4.0 surface stays as shipped and its
existing suites continue to cover it.
Reversible: No at the release boundary - a host that loses its only UI cannot
recover by configuration. Reintroducing a browser surface in a later release
remains possible.
Owner review: approved by owner, 2026-12-01

Note, 2026-12-22: 1.5.0 keeps the browser dashboard. It is deprecated and still shipped in 1.5.0, and its removal moves to a later release. The decision above stands; only the release that carries it out changed.

## D16 — Ring order follows the effective Quota row order

Stage: 6
Status: accepted
Problem: Ring order came from a fixed provider preference. Each rule ranked its
identities from the outermost ring inward, shortest window first, with the
provider's model-group order breaking ties, so a user who saved a different
Quota row order reordered the card's rows and not the session-header rings, and
a header could disagree with the card it summarizes.
Evidence: `src/gui/primary-quota-windows.ts` held that rank per identity and
sorted the surviving candidates by it, while the order a card displays is
resolved independently by `orderRowsByPreference` in `src/contracts/row-order.ts`
from the saved `dashboard.rowOrder` plus the remaining emission order. Two
answers to one question, and the header read the one the user cannot set.
Options considered: Keep the fixed rank and document it; add a separate
ring-order setting; take the order from the effective Quota row order.
Decision: Use the effective Quota row order as the source of ring ordering for
all providers, and keep ring membership and ring ordering separate: a rule still
declares which reported rows may ring, and its existing provider-specific
membership rule is preserved. For Antigravity that keeps all eligible windows
ringing while the card reports three or fewer and only the five-hour windows
once it reports four or more. Visibility is applied and the rings that remain
pack from outermost inward without empty tracks. The order is the user's
existing Quota row order, so row order takes precedence over the previous
independent shortest-window-outermost rule, and no separate ring-order setting
is introduced. Existing row identities and saved ordering preferences are
preserved. The approved default Antigravity row order remains Gemini 5h, Gemini
Weekly, Claude/GPT 5h, Claude/GPT Weekly, so a card that reports three windows
rings Gemini Weekly on the outer track, Claude/GPT 5h in the middle and
Claude/GPT Weekly inside, while a card that reports all four rings only Gemini 5h
outside and Claude/GPT 5h inside.
Why: One order answers both questions. The header then restates the card the
user arranged instead of a second order they can neither see nor set.
Trade-offs: Ring order now depends on user configuration: reordering a card's
rows repaints its header rings, and the same provider can present different ring
orders on two histories. A rule's declared rank no longer decides the ring
order, so it cannot override the order the card presents.
Product impact: The rings agree with the card's row order, and there is no new
setting to keep in sync.
Compatibility impact: None — row ids, saved `dashboard.rowOrder` preferences and
the `primaryQuotaWindows` references are unchanged, so an existing saved order
keeps applying.
Test evidence: This entry records the decision, not a verification run; the
coverage belongs to the ring projection's own suites
(`tests/gui.primary-quota-windows.test.ts`,
`tests/gui.native-session-header.test.ts`).
Reversible: Yes.
Owner review: owner-resolved

## D15 — Keep a measured card through transient failures

Stage: 1
Status: accepted
Problem: A cooldown, a 429, a timeout or another transient failure replaced an
available last-known quota with an error-only card, and the owner read that as
losing the measurement rather than as one failed poll. The retention that
existed could not cover the reported state: the cooldown claim is
cross-process, while the two stores holding the measurement it must not replace
were process-local (`anthropicOAuthLastGood` for the Claude Agent route and the
`inMemoryCache` entry read by the retention branch in `quota-state`). A restart,
or simply the expiry of the persisted provider cache, left a still-running
cooldown with nothing to fall back to.
Evidence: `fetchQuotaProviderResult` consults the persisted cache only while it
is inside the provider TTL, and its retention branch read `inMemoryCache` alone;
`claimAnthropicOAuthUsageRequest` is backed by the state file, so its cooldown
outlives the process that measured the account. Both behaviours were reproduced
with the persisted cache present and the memory cache reset.
Options considered: Show the error card and accept the gap; add a second
retention store; let the existing retention branch read the last measurement the
persisted cache already holds.
Decision: Keep the existing infrastructure and widen its source. A transient or
rate-limited failure that produced no fresh rows now falls back to the persisted
measurement (`ignoreExpiry`), guarded by the same `isProviderCacheScopeCurrent`
check that already fenced it, and a credentials rejection still purges instead
of reattaching. Presentation is one red info marker in the card header whose
tooltip and accessible text carry the concise reason, the measurement time and
the next attempt; the rows stay, no inline sentence and no stale badge appear,
the marker disappears when a fresh measurement lands, and the full error block
is rendered only when nothing is left to show. A rejected credential also
suppresses retained rows at the card, so an earlier account's quota is never
displayed again.
Why: It reuses the retention, scope check, error categories and stale flag that
already existed, adds no polling or retry change, and turns a lost measurement
into one failed attempt the user can see and reason about.
Trade-offs: A persisted measurement is read once past its TTL after a restart,
then removed as before, so a second restart during the same cooldown has nothing
to fall back to until the next successful read. The displayed rows are older than
the card's attempt time, which is why the marker names the measurement age.
Product impact: Transient failures keep the card usable; genuine credential
rejections and account switches look exactly as before.
Compatibility impact: None: no DTO field, storage format or provider contract
changed; the persisted provider cache keeps its existing file and validator.
Test evidence: Focused regressions cover a cooldown surviving a restart, a
credentials rejection never reattaching, another login's measurement never being
reattached, the marker's wording, the marker disappearing on recovery, retained
rows suppressed behind a rejection, and the existing retained-as-interruption
Usage evidence.
Reversible: Yes.
Owner review: accepted for manual UI acceptance

## D14 — Version-gated Web dashboard default

Still in force: D17, which would have superseded it, was withdrawn.

Stage: 1.3.0 release
Status: implemented
Problem: The Native GUI entry point ships from v1.3.0 and needs OpenCode
Desktop 2.2.0+. Hosts below 2.2.0 load the server plugin but cannot open the
Native panel, and D04's opt-in Web transport left those hosts with no UI at all.
Evidence: `ctx.app.version` is part of the `@opencode/plugin` Context and is
available during `Plugin.setup` on 2.2.0; older hosts may omit it at runtime.
Focused lifecycle tests cover 2.1.4 and 2.2.0 with an absent, explicit `true`,
and explicit `false` value, plus a failed version probe. Settings snapshots and
installer output were checked against the same matrix.
Options considered: Keep Web opt-in everywhere (no UI below 2.2.0); always
start Web on `:4144` (changes the posture on 2.2.0+ and contradicts the
Native-first default); gate the default on the host version (chosen).
Decision: An explicit canonical `dashboard.enabled: true|false` always wins.
When the key is absent, the Web transport starts on hosts below OpenCode 2.2.0
and stays off at 2.2.0 and newer. A prerelease counts by its numeric core, so
`2.2.0-beta.1` is at least 2.2.0. A missing or unparseable host version, a
malformed canonical file, or an invalid `dashboard.enabled` value fails closed.
The listener remains loopback-only at `dashboard.port` (default `4144`).
Why: Preserves the Native-first posture where the Native panel exists and keeps
a working local UI for the compatibility range that cannot use it, without
widening the Native compatibility claim.
Trade-offs: Behavior now depends on host version when the key is absent, and the
settings switch reports the effective value while its source still says
`defaults`. On hosts that omit `ctx.app.version`, setup runs one bounded
`opencode --version` probe; if that also fails, Web stays off.
Product impact: Web access is on by default below 2.2.0 and off by default at
2.2.0+; Settings and installer copy describe the same rule.
Compatibility impact: Supersedes D04. Peer range stays `>=2.0.16 <2.3.0`; no
claim is made about untested 2.3.0 hosts.
Test evidence: Policy, parser, lifecycle, settings-snapshot, installer and
README contract tests passed; full `pnpm verify` passed (314 files, 5,186 tests,
50 skipped), and `pnpm run build:gui` produced `dist/gui-experimental.cjs`.
Reversible: Yes.
Owner review: approved default policy

## D13 — Preserve Native dashboard continuity across Settings navigation

Stage: Native stabilization
Status: implemented
Problem: OpenCode routes Settings as its own page, so a normal Settings round-trip
removes the session route subtree, including the side Panel, while `Plugin.setup`
stays alive. The Panel created and disposed its dashboard client on mount, so
returning rebuilt the transport and showed a false `Connecting…` until the health
probe and watch acquisition completed.
Evidence: Desktop routes `/settings` and `/server/:serverKey/session/:id` as
separate pages while the window-level plugin setup remains mounted, and keeps
`Panel.render` mounted while `input.session` changes. Focused runtime tests
observe one transport across consumer unmount/remount and no reconnect callback
or new event stream.
Decision: One window-lived Native runtime owns the dashboard transport and one
window-level location shared by every routed session. The Panel's own location
signal carries that value while it stays mounted; a Settings remount re-seeds it
from the same single value. The first Panel open retains the transport; a hidden
or unmounted Panel returns to the quota scope, and a visible Panel applies its
route scope. A deliberate scope change while the transport is live keeps the
visible `live` state and skips the reconnect callback, but it still replaces the
attempt: the new scope runs its own health probe, invalidation stream and watch.
A failed reacquisition still reports `reconnecting`. Host loss still suspends and
resumes through the accepted path.
Why: Removes the artificial outage without changing shared-runtime ownership or
adding pollers, timers, caches, persistence or a second transport.
Trade-offs: While Settings is open, the window keeps one quota-scoped viewer and
event stream alive; analytics interest is released. Panel navigation is one
memory-only window location; it does not survive a window restart.
Test evidence: Focused runtime tests cover consumer unmount/remount, a session
switch with the Panel still mounted, the Settings remount re-seeding the same
location, scope changes without a reconnect callback or overlapping watches, a
genuine scope failure, host loss and resume, and the hidden-panel scope policy.
Reversible: Yes.
Owner review: pre-release defect correction

## D12 — Native quota notifications

The shared dashboard runtime observes fresh quota snapshots once, independently
of Panel and Slot visibility. Its existing host-scoped quota viewer keeps the
single quota poller active while the plugin runs, including with all dashboard
windows closed; it does not activate analytics. Initial observations and
observations after source handoff establish a silent baseline. Existing card and
row Visibility settings govern eligibility.

The low-quota threshold defaults to 10% remaining and the duplicate cooldown to
30 minutes; both are configurable in Native Settings. Transition detection uses
percent remaining regardless of the display preference. Cooldown fingerprints
are stored in private state, while transition baselines are memory-only.
Persisted cooldown timestamps are pruned once they reach the effective
configured cooldown horizon; a zero cooldown retains no timestamps.

Delivery is best effort: live semantic events reach window presenters without a
held notification RPC, acknowledgment, outbox, or second poller. A focused
window uses the host toast API; a background window uses the host attention API
with a stable event ID, leaving system notification preferences and
cross-window deduplication to OpenCode. An event can be missed if no window is
listening, and separate server processes can race when updating cooldown state.
If a window's notification event stream ends unexpectedly while the host remains
connected, a successful health check permits immediate resubscription. A failed
health check does not start a retry loop; recovery waits for the existing host
connectivity lifecycle. Delivery remains best effort, not exactly once.

## D11 — Recover from the Desktop RPC response deadline

Stage: Native stabilization
Status: implemented; real Desktop soak pending
Problem: OpenCode Desktop 2.2.5 aborts an ordinary RPC request if response
headers do not arrive within 60 seconds. Dashboard `watch` intentionally holds
its response while it owns a viewer, so the host aborts it. Reconnecting the
whole Native client also drops its event stream, refetches data, and can make
quota Slots disappear during an otherwise healthy session.
Evidence: Desktop request-queue source and an isolated SDK/server reproduction;
the observed backend logs contain repeated watch cancellations near one minute.
Decision: Treat the recognized Desktop watch deadline as expiration of that
held watch only. After a successful host health check, reacquire the same scoped
watch in the existing attempt; do not replace its event subscription, mark the
connection reconnecting, notify reconnect listeners, or refetch snapshots. The
shared runtime registers exactly one host-scoped quota viewer for its lifetime
and primes its quota interest once. Because that viewer counts toward `viewers`,
an ordinary window watch abort or silent renewal never takes the original
`viewers === 0` teardown path, so global bounded analytics computes, tracked
pages and cache entries remain untouched until normal LRU eviction or runtime
shutdown. No cache dirtying, poller stop, compute clearing or session reset
occurs on a 2→1→2 window transition. On the quota scope no analytics refresh
runs; on the analytics scope the existing globally tracked pages are polled
normally. Genuine host, event-stream and non-timeout watch failures retain the
normal reconnect/failure path. Release the monitor when the last runtime lease
closes.
Trade-offs: Analytics pages loaded by a closed window can stay warm until normal
eviction; exact page/window ownership is intentionally not tracked. The watch
contract is unchanged (`{ scope }`); no renewal marker, viewer identity, manifest
or timers are added. One extra host viewer keeps the shared pollers alive between
windows and maintains a single quota poller. The RPC API still does not
acknowledge held-viewer acquisition separately; real Desktop timing remains to
be verified by soak.
Test evidence: Focused Native client, Slot-source, RPC lifecycle, snapshot and
host lifecycle regressions cover the quota monitor alone, repeated quota and
analytics deadline renewals without dirtying or refetching, retained analytics
cache across 2→1→2 transitions, concurrent analytics/quota windows, disposal,
and genuine failures; Desktop timing remains unverified.
Reversible: Yes.
Owner review: routine defect correction

## D01 — Isolate Git-backed verification fixtures

Stage: Preflight
Status: accepted
Problem: A full verification run can execute Git-backed tests from a Git hook.
Evidence: `tests/refresh-modelsdev-temporal-script.test.ts` invokes mutating Git
commands in a temporary directory without removing inherited `GIT_*` variables;
such variables can redirect Git away from that directory. The repository already
has `tests/helpers/isolated-git-env.ts` for this risk. The prior incident's exact
cause is not established.
Options considered: Run full verification unchanged; avoid all verification;
isolate the affected fixture and test against a disposable hostile Git target.
Decision: Isolate the affected fixture before relying on full verification.
Why: This contains a concrete test-safety risk without changing product behavior.
Trade-offs: A narrowly scoped test-only fix precedes migration verification.
Product impact: None.
Compatibility impact: None intended.
Test evidence: `npx vitest run tests/refresh-modelsdev-temporal-script.test.ts`
passed 32 tests, including a disposable hostile Git-environment regression;
the focused test also passed with inherited hostile variables targeting a
disposable repository whose HEAD and index remained unchanged. Biome passed.
Reversible: Yes.
Owner review: routine technical decision

## D02 — Host-owned snapshots and explicit transport injection

Stage: 1
Status: accepted
Problem: The HTTP server currently owns the snapshot cache and viewer-driven
pollers, making an independent Native transport impossible.
Evidence: `createDashboardServer` constructed and closed `SnapshotService`;
the existing lifecycle registry already shares one host among leases.
Options considered: Keep ownership in HTTP and create a second service; move
the existing service into the shared host and inject it into the Web transport.
Decision: Make the shared lifecycle host own the service and let HTTP attach to
it; adapt direct test and benchmark callers to own their injected service.
Why: This retains one backend and preserves the existing transport boundaries.
Trade-offs: Internal direct-server callers must provide and close a service.
Product impact: Web behavior is intended to remain unchanged.
Compatibility impact: Internal server-construction interface changes only.
Test evidence: Focused GUI suite passed 184 tests; `pnpm verify` passed with
4,623 tests passed and 50 skipped, plus five cross-surface tests. Windows
symlink-dependent cases were among the skips. Independent re-review passed.
Reversible: Yes.
Owner review: routine technical decision

## D03 — Invalidate snapshots across source-owner handoff

Stage: 1
Status: accepted
Problem: A surviving lease can otherwise receive fresh-looking cached data or
late results from the disposed source owner.
Evidence: The pre-existing cache is shared across leases; session snapshots do
not have a stale field. The host registry record also changed shape.
Options considered: Keep old cache fresh; clear everything; preserve markable
last-good data as stale while rejecting unmarkable old-generation results.
Decision: Track source generations, mark compatible old results stale, reject
unmarkable session results, and version the process-global host registry to v3.
Why: Avoid presenting old-owner data as current without changing DTO contracts.
Trade-offs: A session request crossing handoff can fail; an old v2 host still
holding the port can temporarily block a new v3 host rather than be adopted.
Product impact: Handoff-triggered refetch and explicit errors replace misleading
fresh data; normal operation remains unchanged.
Compatibility impact: A mixed-version in-process reload can require the old
host to release its configured port; no alternate port is selected.
Test evidence: Focused lifecycle and snapshot regressions passed, including
late in-flight results, fallback errors, and legacy registry isolation;
independent re-review found both reported issues addressed.
Reversible: Yes.
Owner review: review recommended

## D10 — Header integration without modifying Desktop registration

Stage: 6
Status: provisional
Problem: The packaged Desktop registers a user-level protocol handler even
with an isolated profile, while header layout needs host-space measurement.
Evidence: Inspection of Desktop 2.2.5 startup and host source; no live Desktop
launch or header measurement was performed.
Decision: Implement the approved Slot against released APIs, measuring actual
DOM/container space, and test realistic constrained and competing-content
fixtures. Do not alter the user's protocol association or create isolation
infrastructure; record real Desktop geometry and interaction as unverified.
Why: The owner clarified that missing live geometry is not a blocker and that
the product design must not change because of this limitation.
Mapping: The shared card DTO carries optional existing row IDs with packed
outer/middle/inner tracks. A provider rule declares only which reported rows may
ring, and D16 takes the order from the card's effective Quota row order:
visibility is applied, the rings that survive start at the outermost track with
none empty between them, so a card with one or two shown ring windows uses the
outer tracks and a hidden ring no longer leaves an empty one. Unclassified
visible percentage cards retain a logo-only token and combined-preview details;
the client does not infer primary windows.
Dynamic Kimi, Gemini and AGY rows, custom providers, and aggregate rows with
unstable window identity are not assigned primary slots without reliable
identities. Budget and auxiliary rows are not promoted to primary rings.
Trade-offs: Automated fixtures cannot establish actual Desktop host behavior;
some providers therefore show details without rings until their primary-window
identities can be established safely.
Test evidence: `pnpm verify` passed with 4,878 tests passed, 50 skipped, and
five cross-surface tests. Mounted DOM fixtures use explicit geometry and
controlled resize observation; they are not a real Desktop layout engine.
Correction: Peak status is refreshed by a local one-shot timer at relevant
temporal boundaries, without backend polling. Header fit uses measured host
title and action geometry and measured overflow-chip widths. A host too narrow
for even one chip can still clip the fallback; real Desktop behavior remains an
unverified integration check. Mistral Vibe and Antigravity CLI joined the ring
projection once their row identities were established (typed `Vibe budget`
named metric, declared CLI bucket ids). Antigravity's ring membership is
conditional on what the account reports, because the CLI prints only the buckets
that account has: with three of its four declared ring candidates reported every
one of them rings (under D16's row order the account observed so far rings Gemini
Weekly outside, Claude/GPT 5h in the middle and Claude/GPT Weekly inside), and
with all four of them reported only the two five-hour windows ring — the Gemini
five-hour window on the outer track and the Claude/GPT five-hour window on the
inner one — so a weekly window never substitutes for a missing five-hour bucket.
The cutoff counts the declared ring candidates (`named:gemini-5h`,
`named:gemini-weekly`, `named:3p-5h`, `named:3p-weekly`) the card actually
carries, not every window the CLI prints: a bucket id outside those declarations
neither rings nor pushes the card over the cutoff. The Gemini five-hour bucket id
`gemini-5h` is inferred from the documented `<model-group>-<window>` pattern; no
`/usage` read on any account has ever reported that bucket and no public CLI
documentation names the bucket ids, so that track stays empty on this account.
Ring packing applies to every provider with a known window length, and since D16
each provider orders the rings it keeps by its own effective row order rather
than by a shared window-length rule. A plan allowance that the provider reports
as spend against a budget is promoted only by that provider's own primary-window
rule, never by result type alone.
Placement correction: the rings sit directly left of the header's context
indicator, and the Slot's `order` alone puts them there. Desktop 2.4.4 renders
every `session.header` contribution as a direct child of the header's action row,
sorted ascending by `order ?? 0`, and the context indicator is the builtin
`context` plugin's own contribution at `order: 10`; ours therefore sits between
the plugins that belong on its left (default 0, the live meter at 4) and that
indicator. The host publishes no anchor or priority field, so another
contribution that picks an order inside that band can still render between the
two. The action row is content-sized — its only flexible content is the title
beside it — so an auto margin takes no space in it: an earlier attempt that
raised our order above the indicator and added `margin-inline-start: auto` put
the rings past the indicator, and the margin measured zero. The rendered fixture
now builds the row from the host's sort and the action row's real sizing.
Reversible: Yes.
Owner review: owner-directed clarification

## D07 — GUI build and narrow native seams

Stage: 4
Status: provisional
Problem: Desktop requires a host-loaded GUI bundle; it does not supply the
browser-only `@opencode/ui` imports or the Web provider-logo asset route.
Evidence: The official GUI Vite preset emits a single CJS bundle and limits
host-provided modules. The existing Quota and temporal components are Solid/DOM.
Options considered: Separate package or duplicate Quota; reuse shared views and
replace the existing UI and logo seams only for the GUI bundle.
Decision: Build one `./gui-experimental` export with SDK 2.2.0 and reuse shared
Quota/temporal views with a small native primitive and bundled-logo adapter.
Why: This keeps the product implementation and backend shared without relying
on localhost or adding a cross-host framework.
Trade-offs: Inline logos increase bundle size; native popover placement and
host styling require real Desktop verification.
Product impact: Experimental Desktop Quota slice; Analytics and Settings
remain later stages rather than being represented as complete.
Compatibility impact: GUI requires Desktop 2.2.0+; see D09 for the server
peer range and the limits of the packed-host evidence.
Test evidence: `pnpm verify` passed: 4,736 tests passed, 50 skipped, plus five
cross-surface tests. Native bundle and shared-view tests passed; live Desktop
geometry, interaction and host loading remain unverified.
Reversible: Yes.
Owner review: review recommended

## D09 — Bounded OpenCode SDK peer range

Stage: compatibility verification
Status: provisional
Problem: The exact 2.0.16 plugin peer rejects strict installations with newer
OpenCode SDKs, including those required by the experimental Desktop GUI.
Evidence: The packed server plugin completed setup, health and settings RPC,
and cleanup in isolated Bun SDK hosts 2.0.16, 2.1.4, 2.2.0 and 2.2.5 with Web
off. The original exact peer failed strict npm resolution on the newer versions.
Options considered: Keep the exact peer; raise the minimum to 2.2.0; permit
the tested 2.0–2.2 minor lines while excluding the next unverified minor.
Decision: Declare `>=2.0.16 <2.3.0`; retain the exact 2.2.0 build SDK and the
separate Desktop 2.2.0 minimum.
Why: Preserve the tested legacy server path while allowing strict installation
alongside the tested newer SDKs.
Trade-offs: The range includes patch releases not individually exercised; a
future minor requires new compatibility evidence. Node's direct CJS import of
the GUI bundle is not a Desktop loader test, and real Desktop loading remains
unverified. Forced dependency trees can duplicate OpenCode internals; use
normal peer resolution instead.
Test evidence: Isolated host probes passed at the four specified versions;
strict peer resolution on an isolated staged package passed those versions and
rejected the adjacent bounds. `pnpm verify` passed: 4,778 tests passed, 50
skipped, plus five cross-surface tests.
Reversible: Yes.
Owner review: review recommended

## D08 — Share route containers and Settings form

Stage: 5
Status: provisional
Problem: Native requires the complete existing dashboard hierarchy and
revision-safe Settings without duplicating feature logic.
Evidence: Web route containers already compose the existing views, charts,
visibility catalog and canonical settings form.
Options considered: Reimplement each Native feature; extract and reuse the
existing route containers with a small host navigation and SettingsPage shell.
Decision: Share the route containers and settings form; retain native-local
navigation and host lifecycle only. Show the Web switch in Native Settings.
Why: One feature implementation preserves product semantics across transports.
Trade-offs: Host-specific layout, focus and popup behavior still need Desktop
verification; the settings page uses a separate viewer of the same runtime.
Product impact: Native navigation and Settings target existing capabilities;
unavailable settings are reported rather than showing hidden cards by default.
Compatibility impact: Uses the experimental OpenCode SettingsPage API.
Test evidence: Independent re-review found the addressed Settings and
visibility issues resolved. `pnpm verify` passed: 4,778 tests passed, 50
skipped, plus five cross-surface tests. Real Desktop testing remains pending.
Reversible: Yes.
Owner review: review recommended

## D06 — RPC viewers and setup-scoped registrations

Stage: 3
Status: accepted
Problem: Native and Web need the same snapshots and viewer-driven pollers, while
multiple plugin setups may share a host but have distinct SDK cleanup scopes.
Evidence: OpenCode's RPC registration is scoped to its originating setup; its
registry supports multiple same-ID registrations and routes to the latest.
Options considered: Share one registration across SDK scopes; register per
setup while sharing the snapshot invalidation subscription.
Decision: Register per setup, share the runtime/subscription, and hold a scoped
viewer for the duration of an abortable RPC watch. Combine Native viewer scopes
with existing Web interest rather than adding independent polling.
Why: A registration shared across SDK scopes can disappear when its creator
unloads; per-setup registration keeps a surviving setup callable.
Trade-offs: Correct watch cleanup depends on host cancellation behavior; real
Desktop disconnect/reconnect behavior remains to be verified. Existing Web
tabs retain their legacy shared scope semantics.
Product impact: Native and Web receive the same data and settings invalidations.
Compatibility impact: Uses the official RPC API available in SDK 2.0.16.
Test evidence: Scoped-finalizer, workspace routing, reconnect and lifecycle
regressions passed; independent re-review passed. `pnpm verify`: 4,684 passed,
50 skipped, plus five cross-surface tests; Windows symlink cases were skipped.
Reversible: Yes.
Owner review: review recommended

## D04 — Canonical opt-in Web transport

Still in force: D17, which would have superseded it, was withdrawn.

Stage: 2
Status: accepted
Problem: Web must be optional without disabling the shared runtime or making
GUI-independent recovery depend on Native functionality.
Evidence: Runtime settings already use revision-checked canonical JSONC, and
the lifecycle reads its fixed port at plugin startup.
Options considered: An automatic mode or recovery CLI; an explicit canonical
boolean with a full OpenCode restart after editing.
Decision: Use `dashboard.enabled`, default `false` for absent, invalid and
upgrade configurations; keep the runtime alive when Web is off or fails to bind.
Why: This implements the approved policy with the existing configuration and
ownership machinery and no additional process or recovery command.
Trade-offs: Web users must opt in and restart OpenCode; enabling it does not
change a running host until restart. Mixed-version in-process reloads may leave
an older listener alive, so recovery instructions require a full restart.
Product impact: Web is no longer available by default, including on upgrade.
Compatibility impact: Existing configured `dashboard.port` remains effective
when Web is explicitly enabled; Native Settings integration follows later.
Test evidence: `pnpm verify` passed: 4,636 tests passed, 50 skipped, plus five
cross-surface tests; Windows symlink-dependent cases were among the skips.
Reversible: Yes.
Owner review: important but reversible

## D05 — Native RPC trust boundary

Stage: 3
Status: accepted
Problem: The official plugin RPC does not supply caller identity for a
per-method authorization check, while dashboard settings include writes.
Evidence: OpenCode 2.0.16 and 2.2.5 route RPC through server-wide authorization;
the normal CLI binds loopback and uses a generated password. Authenticated
remote callers can invoke registered methods, and custom passwordless embedded
servers rely on the embedder's access control. RPC handler context exposes no
documented caller identity. See the official server authorization middleware
and RPC handlers in the corresponding OpenCode source tags.
Options considered: Depend on host authorization; invent an independent
credential system; omit required Native settings operations.
Decision: Use the supported host authorization boundary and expose only the
explicit, validated dashboard operations; omit credentials and internal paths.
The existing settings-path display remains an exception already exposed by Web.
Why: This is the documented server transport and preserves the shared backend
without inventing an unsupported authentication system or removing settings.
Trade-offs: An authenticated OpenCode server client can invoke the registered
methods; a passwordless embedder must provide its own access control.
Product impact: Native and Web use the same settings model.
Compatibility impact: Depends on OpenCode's server security configuration.
Test evidence: Contract/security review and focused tests passed; real host
authorization and Desktop integration were not exercised in this workspace.
Reversible: Yes.
Owner review: review recommended
