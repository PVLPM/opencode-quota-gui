# v1.4.0 — Quota Usage, local observation history and model attribution

Living implementation record. Another agent must be able to resume from this
file plus `git log`. Product scope is fixed by the owner brief (Usage view,
local history, attribution, optional Claude Code / Codex import); this file
records technical decisions and progress only. Open product questions are
listed separately and are never silently resolved.

Branch `feat/v1.4.0`, base `main@8c0aad2e` (v1.3.3).

## Status

| Workstream | Scope | State |
|---|---|---|
| A | Investigation, contracts, plan | done (this file) |
| B | Observation store + polling capture | done: SQLite store, recorder, budget rows with a scheduled reset (D11) |
| C | Effort on owned steps + interval activity query + attribution | done, attribution deferred: the certified activity coverage (D7.1) now feeds the separate recorded-activity read (D13), while model attribution itself stays deferred (D7.2); uncertain reset boundaries (D4) |
| D | Claude Code / Codex opt-in import + dedupe | done: parsers/readers, settings, schema v3, scheduling, exclusions, activity query, per-session unknown Codex accounts, per-harness delete (D10.3) |
| E | Usage navigation, charts, inspection, breakdown (browser + native) | done: redesign against owner feedback (shared frame tabs, compact plot, account meta); model breakdown UI removed with the D7.2 deferral |
| F | Integration, benchmarks, review, screenshots, draft PR | done: Oracle + security reviews fixed, integrated verify, responsive screenshots; draft PR #41 awaiting external acceptance |
| G | New providers: Mistral Vibe, Antigravity CLI | done (see capability matrix) |
| H | Analytics index and warm presentation in `analytics.sqlite` (D14) | v1.4.0 integration candidate: draft PR #42 into `feat/v1.4.0`, awaiting external acceptance |

## Investigation findings (summary)

- Polling: one host per OpenCode process (`src/gui/lifecycle.ts`), one quota
  cycle per `minIntervalMs` (default 60 s, `src/gui/snapshot-service.ts`).
  Claude Agent has its own cross-process OAuth throttle (default 3 min).
  No cross-process poll owner: two OpenCode processes poll independently.
- Provider results go through `fetchQuotaProviderResult`
  (`src/lib/quota-state.ts`): within TTL (= `minIntervalMs`) a result is
  replayed from memory or from the shared on-disk cache **without an HTTP
  request**. The cache entry `timestamp` is the fetch time of the genuine
  measurement and survives replay — the basis of observation identity.
- Last-good retention marks a card `stale: true`; cooldown skips appear as
  `errors[].attemptOutcome = "cooldown" | "reuse"`.
- `accounting.observedAtIso` is provider observation time, present only for
  claude-agent, anthropic, xai, cursor (local now) and some custom providers.
- Identity: `cardId = providerId:sha256(domain‖identityKey)`; `rowId =
  cardId#rowKey` from semantic metrics. Privacy-safe opaque hashes; stable.
- OpenCode records **no account identity per message** — only providerID,
  modelID, `model.variant` (effort), tokens, cost, times.
- Analytics worker keeps deduplicated owned steps in hour buckets with
  precomputed API-equivalent cost; effort (`variant`) is staged but dropped
  in `toOwnedStep` (`src/gui/analytics-model.ts`).
- At the start of v1.4.0 the plugin wrote JSON only; a read-only SQLite
  wrapper existed for `bun:sqlite` (OpenCode host) and `node:sqlite` (Node
  CLI). Usage history (D1) and the Analytics store (D14) now write SQLite.

Full capability matrix: see [Provider capability matrix](#provider-capability-matrix).

## Architecture decisions

### D1 Storage: plugin-owned SQLite (WAL)
`<private state dir>/usage-history.sqlite` via the same runtime selection as
`src/lib/opencode-sqlite.ts` (bun:sqlite inside OpenCode, node:sqlite on Node).
No new dependency. WAL + `busy_timeout`, every write in one `BEGIN IMMEDIATE`
transaction; unique constraints make concurrent identical writes idempotent.
JSON + lock files (existing convention) are unsuitable for indefinitely
growing, range-queried history. No retention cutoff, no deletion.

Durability: `synchronous = NORMAL` in WAL means a process crash loses nothing
already committed, but a sudden power loss may lose recent committed
transactions. The exact number is not bounded to one poll cycle: losses depend
on the OS, the filesystem and when WAL checkpoints complete, so several
collected cycles can be lost. That is an accepted trade-off for local quota
history: it avoids one fsync per cycle. `busy_timeout` is applied before the
`journal_mode = WAL` switch so opening a database another process is writing
does not wait on the default multi-second timeout. The recorder uses a 250 ms
timeout and carries a small bounded number of cycles over to a later
observation. This is a bounded synchronous wait, not nonblocking: a contended
open or write can still stall the host event loop for up to that timeout, which
is why it is kept short. A failed open is retried on a later observation, and a
failed setup closes the handle. Dashboard reads use the same 250 ms read-only
timeout and never trigger a provider request.

Windows file permissions: the directory is created with mode 0700, but Windows
ignores POSIX modes. The database file therefore inherits the ACL of the
private state directory (`%LOCALAPPDATA%`/OpenCode state) just like the other
plugin state files; no explicit per-file ACL is set. Unix additionally applies
`chmod 0600` best effort.

### D2 Observation identity
A sample is `(seriesId, measuredAtMs)`. `measuredAtMs` = provider
`accounting.observedAtIso` when supplied, else the cache-entry timestamp of the
genuine fetch (propagated from `fetchQuotaProviderResult`, unchanged on
replay). A replay from memory or another process's disk cache therefore maps to
the same sample and is ignored. Retained (`card.stale`) cards and cooldown /
reuse outcomes never produce samples; they produce interruption evidence.
Cursor's `observedAtIso` is local compute time, so Cursor is marked
`locally-estimated` and not treated as a provider measurement.

### D3 Series and run-length storage
`series` = one (cardId, rowKey) percent or quantity row, with last-seen
provider label and row label only. Account and plan labels are identity-bearing
(possibly an email or workspace name) and are never persisted; Usage resolves
those from the current live cards or a neutral opaque-hash fallback. A late or
duplicate sample never overwrites newer series metadata. Unchanged consecutive
samples of a series in the same epoch extend one `run` row (`first_at`,
`last_at`, `sample_count`) instead of inserting a row per poll — lossless for
every derived quantity (flat interval, endpoints, sample count) and bounded by
change frequency, not poll frequency. A run is only extended across a
continuous link (D5).

### D4 Epoch / reset semantics (pure, `src/gui/usage-intervals.ts`)
Reuses the proven-reset rule of `src/lib/quota-reset-notifications.ts`
(`updateObservation`): a scheduled reset is proven when the later observation
is at/after the earlier observation's `resetAt` and the new `resetAt` is later.
- remaining non-increasing, reset not passed → same epoch (reset-time jitter of
  offset-derived providers does not split an epoch).
- remaining increased without a proven reset → `replenished` boundary
  (refill, banked/manual reset, correction) — never negative burn.
- unit / capacity / limit / plan identity change → `identity-change` boundary.
  Capacity and plan identity are carried per sample through an internal side
  channel (never new card-DTO fields); standalone quantity rows are out of
  scope because they carry no capacity.
- no reset information and value increased → `uncertain` boundary.
- the earlier sample's known `resetAt` is already in the past at the later
  sample, and the later sample carries no reset of its own → `uncertain`
  boundary: whether the window rolled over cannot be established, so neither a
  decrease nor an increase is measured across it. An estimated earlier boundary
  follows the same rule, because the rollover may have happened anywhere inside
  the gap. Two samples that both report a reset keep the exact/estimated
  rollover rules above.
- `current` axis start: the latest epoch's proven **exact** provider reset when
  the derivation sees it, otherwise the first observed point of that epoch. A
  latest-epoch read returns the run that opened the epoch in `preceding`, so the
  derivation never has to guess. The unobserved prefix is axis space only: no
  point, link or interval is fabricated for it, and an estimated reset or an
  unknown duration keeps the first observed point as the start.
- duplicates (same sample) ignored; out-of-order samples ordered by
  `measuredAtMs`. A sample inside an existing run with the same value only
  increments `sample_count`. A different value never splits or fabricates an
  endpoint: it is stored as conflict evidence and the derivation renders an
  `uncertain` boundary at that time instead of a step. A sample in a gap between
  runs becomes its own unlinked run and unlinks the following run.
- reset precision is stored per run: an absolute provider reset is `exact`; a
  provider-derived `now + offset` reset (MiniMax, OpenAI
  `reset_after_seconds`, Cursor's local cycle) is `estimated`. Run extension
  compares estimated reset epochs with poll-scale jitter tolerance, not exact
  timestamps.
Reset marker time: the earlier observation's `resetAt` when the provider
supplied it as an absolute timestamp; otherwise "reset between observations".

### D5 Continuity (observed vs unobserved)
Consecutive samples are a continuously observed interval when the same
collector run recorded them as consecutive attempts for that card with no
intervening failure/cooldown/retained cycle **and** the elapsed time is at most
twice the collector's configured poll interval at that time (timer/sleep
tolerance). Otherwise the interval is unobserved: the epoch's one line still
crosses it, the interval is inspectable and its tooltip names a monitoring gap,
and only a boundary disconnects the line.
Explicit interruption evidence always wins over the elapsed-time tolerance: a
recorded failed/cooldown/retained/missing attempt between the two samples, or a
different collector session, breaks the link even when the elapsed time is
inside 2×. The tolerance absorbs scheduling jitter only, never a known gap.
*Technical tolerance (2×) recorded for owner review — see Q3.*

### D6 Burn
`observedBurn = prevRemaining − curRemaining` in percentage points per series
and epoch, only for intervals without a boundary, clamped never negative
(increase ⇒ boundary, D4). Never summed across series/windows.

### D6.1 Unconfirmed account continuity
A provider whose output names no account (registration
`usageAccountContinuity: "unconfirmed"`; today only `antigravity-cli`) cannot
prove two measurements belong to the same subscription: a CLI login switch
would otherwise splice two accounts into one series and fabricate burn. Every
observation is still stored and drawn, and equal readings keep their normal
link, but a decrease between two runs is an `uncertain` boundary (null burn,
nothing attributed). Epochs and the current axis are unchanged. The Google AGY
companion keeps its account-scoped burn.

### D7 Attribution (estimate)
For a series interval with burn ΔQ > 0: eligible activity = owned steps whose
`completedAtMs ∈ (t0, t1]`, provider matches the card provider, and, for
model-specific windows, the model belongs to that window. Weight = precomputed
API-equivalent cost. `est_i = ΔQ × w_i / Σw` **only when attribution is
complete**: account resolvable (D8), every eligible step priced, Σw > 0.
Otherwise the interval's ΔQ stays `unattributed` with a reason
(`no-activity`, `ambiguous-account`, `unpriced`, `zero-weight`) while recorded
tokens and costs are still shown. No effort multipliers, no delay buffer.

D7.1 implementation note: attribution is only certified from an activity read
that reports analytics coverage of the queried intervals. `activity()`
(`src/gui/analytics-engine.ts`) reports `coverage.complete` from the persisted
index extent (`coversSince` plus `extent.untilMs`) and only while the coverage is
trusted (loaded index, trusted coverage, no newer sidecar, readable source); an
uncovered or stale read schedules the same bounded background refresh a group
snapshot schedules, never a foreground scan. Until a read certifies coverage the
snapshot reports `activityUnavailable`: burn, links and stored points stay
displayed and no interval is reported as completely attributed. Superseded for
attribution in v1.4.0 by D7.2: the chart read no longer certifies coverage and
never reports `activityUnavailable`. The same certified coverage is what the
separate recorded-activity read requires (D13).

### D7.2 Attribution deferred to v1.5.0 (release blocker)
Opening the Usage view took ~130 s on the owner's machine. Measured cause:
`usage()` joined recorded activity through the analytics worker, and that worker
is single-threaded, so its scan of the 7.6 GB OpenCode database (cold index:
revision discovery ~1-4 s plus historical payload read ~9-10 s on an idle
machine, far longer with live sessions) outlived the 60 s host RPC timeout.
Every `dashboard/usage` request ended at ~60 s with status 499 and the client
re-joined. With a warm index the quota-history query is 3-7 ms and a whole
snapshot 8-15 ms for every range; only the activity read was expensive, and the
first reply after an 11 s cold wait still came back `activityUnavailable`, i.e.
unattributed.

Owner decision: defer model attribution to v1.5.0. Most activity happens outside
OpenCode (T3 Code through Claude Code or Codex), and those transcripts carry no
quota account identity, so that activity cannot be reliably attributed to a
quota account in the first place.

Implemented in `src/gui/usage-service.ts` and `src/gui/sources.ts`: `usage()`
has no activity seam, never starts or awaits the analytics worker, and the
snapshot reports the deferred shape — `models: []`, no per-interval
`activity`, no `breakdown` rows, `attributedBurnPercentPoints` 0. It does **not**
set `activityUnavailable`: that flag means a failed read, and nothing failed.
`unattributedReason` stays absent for observed intervals, because no activity
read happened and no reason may be claimed; `unobserved-interval` is still
derived from the observations themselves and is unaffected.

Unchanged: burn, points, links, resets, conflicts, monitoring gaps, the
`importedActivity` sections read from the plugin's own SQLite store, and the
quota-history store schema. Each section is now merged into the recorded totals
and the one Usage breakdown of every card of the provider its harness bills, and
stays a standalone section only when no card of that provider exists at all;
imported Codex quota history joins the same card by the same rule ("Imported
Codex history in the OpenAI card"). `usage-attribution.ts`
and the worker `activity` command stay in place as reusable implementation for
v1.5.0. The D8.1 presence-span rival eligibility left the snapshot builder with
the deferral (it only ever fed attribution); the store still computes the spans.

### D8 Account eligibility
OpenCode serves a provider through one credential at a time and records no
per-message account. Activity through provider P is attributable to account A
only when A is the **only** account of P with observations overlapping the
interval. Multiple concurrent accounts → `ambiguous-account`. External use of
the same subscription can never be excluded; the UI always discloses this.

D8.1 implementation note: "sole" is decided from positive evidence only, and
that evidence is a **presence span** per rival card. A rival's span runs from
its earliest recorded evidence — a successful run or a recorded `error` /
`cooldown` / `retained` cycle, which proves the card was in the collector
snapshot while producing no sample — through its latest. `missing-row` is not
presence evidence: the store also emits it for a card that left the snapshot.
An interval of A is ambiguous iff it overlaps any rival span; history strictly
before a rival's first evidence predates its configuration, because the
collector records every configured account each cycle as either a success or an
interruption, so A may still be sole there. A rival in the live card list is
configured right now, so its span keeps an open end and covers every later
interval. A live rival with no recorded evidence at all (first cycle pending)
has no known start; it is treated as present only for the newest interval, never
for the whole history, because the store keeps no configuration timestamps.

Recorded for owner review: gaps inside a span stay conservative — a
card removed and re-added is treated as present in between, never as two spans.
The store read is one aggregate over `usage_series` bounds and
`usage_interruptions` (both run-length compressed), so it is proportional to
cards × windows, not to polls; `queryLatestEpochs` returns it too, which is how
a rival that only ever failed becomes visible in the `current` range. Residual
risk: a card observed in a cycle with no measurement mark and no error records
nothing, so its first evidence can lag its configuration by those cycles.

### D9 Effort
Promote `variant` onto `OwnedStep`: absent ⇒ unknown; `"default"` kept
distinct as explicit default where OpenCode recorded it. Never reconstructed
from the current selector.

### D10 External harness import (opt-in, per harness)
Settings flags `usageImport.claudeCode` / `usageImport.codex` (default off).
Importers read structured metadata only (timestamps, model, effort when
recorded, token counters, Codex `rate_limits` observations) into the same
store with `source` provenance; prompts, responses, tool payloads and paths
are never persisted. Dedup: Codex cumulative counters → per-turn deltas with
reset handling; Claude Code `message.id + requestId`. Cross-harness: OpenCode
Claude Agent invocations that also write Claude Code transcripts are excluded
from import when the shared identifier links them; otherwise kept as a
separate source and never merged into a "complete" attribution.

D10.1 implementation notes: Codex uses only `token_count` totals (per-delta;
`token_usage_record` is ignored to avoid double counting; a total decrease uses
`last_token_usage`). Claude Code groups identical `message.id + requestId`
lines by per-counter maximum. Only hashed thread/session/message identifiers
and file-cursor keys are persisted. Discovery reads plain `.jsonl` rollouts
(`sessions/`, `archived_sessions/`) and Claude `projects/` recursively; Codex
`.jsonl.zst` archives are not decompressed.

D10.2 integration (part 2):
- Settings `usageImport.claudeCode` / `usageImport.codex` default false, are
  validated and GUI-writable, and appear in normal settings provenance. No UI
  controls were added by this lane.
- Store schema v2 adds `usage_import_invocations`, hashed per-message keys,
  and the hash-only exclusion set. Schema v3 adds `usage_runs.reset_precision`,
  which imported Codex readings fill from the provider: `resets_at` is an
  absolute provider timestamp (`exact`), while `resets_in_seconds` is a local
  offset (`estimated`). Import cursors and last outcome live in
  `usage_meta` (`import_state:<harness>`), so restarts resume, and a
  disabled-to-enabled transition resumes from those persisted per-file cursors
  too: disabling keeps the cursor, so only an absent cursor — a fresh opt-in or
  a deleted history — backfills from offset 0.
- Import runs only after a live quota cycle the host already performs. It is
  single-flight and debounced by that poll interval, reads at most 16 MiB of
  newly appended data per harness per opportunity, and never performs a
  provider request.
- Cross-harness exclusion: OpenCode's Claude Agent integration writes
  Claude Code transcripts. Host `data.native.sessionID/messageID` values are
  hashed with the reader's session/uuid key functions and stored at observe
  time; imported records carrying those keys (whole session or one message)
  are excluded at query time. No OpenCode integration writes Codex rollouts,
  so Codex has no exclusion and remains a separate source, never merged into
  OpenCode attribution.
- Imported Codex rate limits become `codex-import` series whose `cardId` is
  `codex-import:<accountHash>` with row keys `window:five_hour` /
  `window:week` for exact 300 / 10080 minute windows, otherwise
  `named:<limitId>|<window>|<minutes>`. Stored identity and ids never change;
  the *presentation* joins them to the OpenAI account card while that account
  is provable (see "Imported Codex history in the OpenAI card" below).
- A rollout without `creator_account_id` carries no account identity, so those
  readings are scoped to the session (rollout thread) they came from:
  `codex-import:unknown:<threadHash>`. An unknown account is never merged with
  another session's readings, so the interval derivation cannot measure
  consumption between two possibly different subscriptions. The thread hash is
  persisted in the reading, so re-imports stay idempotent; account-hinted rows
  keep the unchanged `codex-import:<accountHash>` id.
- Imported activity is grouped by provider/model/effort and priced through
  `priceTokenBuckets`; provider ids are `anthropic` for Claude Code and
  `openai` for Codex. It is returned only as `UsageSnapshot.importedActivity`
  sections labelled per harness, read over the requested range and never
  attached to a quota-window interval. The enrichment read additionally merges
  each card's span of the harness that bills it into that card's own recorded
  total (owner decision: usage groups per provider), so the sections remain
  only as the standalone presentation for imports no card of their provider
  exists for.
- A harness section's identity is its import source, never the quota provider
  that bills the same tokens: the name comes from the harness id (`claude-code`
  → Claude Code, `codex` → Codex) and the mark is resolved from that same id
  through the provider catalogue, while the provider ids above price and group
  the rows and are not a display identity. Mistral stays the vendor identity of
  its Quota card, and Vibe and Studio remain distinct budget rows inside that
  card. Nothing is renamed to make the breakdown legible: provider ids, card
  ids, row ids and the `ProviderCard` schema are unchanged. The duplicate
  Mistral billing presentation stays a separate issue, and it is not a naming
  one.
- Imported fields are whitelisted before persistence: effort must be a known
  Codex/OpenCode value, model ids must match a conservative model-id shape
  (otherwise `unknown`), and an opaque Codex `limit_id` is hashed for row keys,
  metrics and neutral "Codex limit <hash>" labels. Cursor state carries only
  consumed metadata (hashed thread/account keys, counters, sanitized
  model/effort).

### D10.3 Privacy and retention

- Harness files are opened read-only. No transcript, directory or harness
  database is ever written, renamed or deleted; the only deletion this feature
  performs is on rows in the plugin's own `usage-history.sqlite`.
- Only whitelisted metadata is stored: timestamps, model, effort, token
  counters, and Codex `rate_limits` observations (used percent, window minutes,
  reset instant or offset, reset precision, hashed limit id). Prompts,
  responses, tool payloads, file contents, paths and account/plan display
  labels are never persisted.
- Identifiers are domain-separated unsalted SHA-256 hashes over the raw id
  (`hashUsageImport(<domain>, id)`). They are linkable by anyone who already
  knows the raw id and are not reversible; session, message and thread keys
  exist only for deduplication and for excluding OpenCode-owned Claude Agent
  records.
- Whole transcript lines are parsed in memory only, far enough to extract the
  fields above, and then dropped; between runs nothing survives except the
  cursor and the hash-only exclusion set.
- There is no time-based retention. Imported rows stay until they are deleted,
  and turning an import switch off keeps everything already imported.
- The per-harness **Delete imported history** action in Settings removes that
  harness's `usage_import_invocations` and `usage_import_invocation_keys` rows,
  its Codex `codex-import` series with their runs, interruptions and conflicts,
  and its `import_state:<harness>` cursor, in one SQLite transaction that rolls
  back on failure. Live polled history and the other harness are untouched. The
  hash-only exclusion set is kept: it holds OpenCode's own Claude Agent
  identities and must still apply to a future re-import, so it is not
  harness-scoped import data.
- The deletion shares the importer's single-flight: a scan that already started
  finishes first and its rows are part of what is removed, and no scan starts
  until the transaction has committed, so an in-flight import can never
  re-insert rows behind the delete. Removing the cursor makes a later run
  re-read from offset 0, which stays idempotent through the dedupe keys. The
  action never changes the switch, so a harness that is still enabled re-imports
  on its next opportunity.
- Responses and logs carry counts only (deleted invocations, deleted imported
  rate-limit series); no path, hash, identifier or row content is returned.
- The single-flight above is per process, and several OpenCode hosts share one
  `usage-history.sqlite`, so the store fences deletions across processes too. The
  importer reads the harness's generation counter (`usage_meta` key
  `import_generation:<harness>`, absent = 0) when a scan starts and passes it to
  the one transaction that commits that chunk's rows and cursor; a deletion
  increments the counter inside its own transaction. A scan that awaited
  transcript I/O across a deletion therefore commits nothing — it neither
  restores the deleted rows nor re-creates the cursor — and abandons that
  harness for the opportunity, so the next one re-reads from offset 0. The
  counter reuses `usage_meta`, so no schema migration is involved.

### D11 No new traffic
Capture hooks into the existing `createDelegatingSource.quota` observation
path next to the notification observer. No provider request is added, and
Usage reads never trigger provider polling. Budget rows with a scheduled
reset are recorded.

### D12 Claude Agent: a refused attempt keeps the last measurement
`src/lib/anthropic.ts` reads the Claude CLI login and calls the account-scoped
usage endpoint once per claim (`ANTHROPIC_USAGE_URL`, enhanced form first).
Requests are spaced and de-duplicated per credential (`recent`), and
cross-process by `src/lib/anthropic-oauth-throttle.ts`, which stores timing
only: `issuedAtMs`, `lastAttemptAtMs`, `blockedUntilMs`, `failureCount`.
`Retry-After` is honored in full (up to a 24 h sanity bound); our own backoff
is `60 s · 2^failures` capped at 5 min, and the spacing (default 3 min, floor
1 min) applies to every attempt. Nothing here polls faster than that.

A refusal proves nothing about the account's quota, so the login's last valid
measurement is kept (`lastGood`, one entry per credential, replaced only by the
next measurement) and reported beside the failure as `retainedQuota`. The card
then shows those rows with their own `observedAtIso`, marked retained/stale,
with the failure muted behind "Updated … ago · retrying in …". A card never
re-reads a retained value as a new measurement: the failure keeps its
`failureCategory`/`attemptOutcome` (`transient`, `cooldown`) and `retryAtMs`,
`quota-state` refuses to serve an error-bearing snapshot from cache (so no
replay), and the usage recorder stores a `retained` interruption instead of a
sample. A credential rejection (401/403) carries nothing: the account may have
changed, so the rows go and the error stays red.

Refusal diagnostics (D12 follow-up): the request path records only evidence it
already observed — a numeric `httpStatus` for every refused response including
the 429, and a `failureKind` (`timeout`, `response-body`) where the fetch layer
or the parser observed the failure directly. `src/providers/claude-agent.ts`
maps those fields to one short plain message per category (rate limited with
the local retry clock, waiting for the next allowed request, timed out,
unreadable response, service error, other status, no response). Messages are
fixed text plus a number and a clock time; response bodies, tokens and account
details never reach them, and polling, spacing and backoff are unchanged.

Limitation (external, not fixable here): the endpoint is rate limited per
account, and this plugin can only coordinate its own instances on one machine
through the shared throttle file. Another Claude client on the same
subscription — including a desktop app hosting Claude Code — may call the same
endpoint with the same login, and its requests are invisible and uncontrollable
here. A 429 can therefore still occur; the plugin degrades to the retained
measurement plus a cooldown deadline instead of an empty error card. The status
that produced a historical failure is not recorded anywhere durable, so the
exact HTTP status on a machine is only observable live (a 429 shows the
"paused after HTTP 429" cooldown text in the diagnostics message).

### D13 Recorded activity beside the quota: a separate, analytics-fed read
Model attribution stays deferred to v1.5.0 (D7.2), but the owner requires the
recorded token totals and their API-equivalent cost to be visible beside quota
consumption, as independent observed quantities: in each quota window's own
header, and per inspected interval in the chart tooltip. They are never allocated
to a model, never summed into the quota percentage and never worded as the cause
of a change.

Each window header reads `5h [38% remaining]` on the left, using the Quota card's
own percentage chip (same classes, same severity colours, same
Remaining/Used preference), and `Monitored 62% usage · 12.9M tokens · $3.92` on
the right. The monitored value is the window's own `observedBurnPercentPoints`,
so it is consumption inside the displayed period rather than `100 - remaining`,
and it is never capped at 100% when a range spans several quota windows. The
token and cost numbers are summed over that window's own elementary intervals,
never over the account: a current five-hour chart and a current weekly chart
therefore report different totals. A total must also describe the interval that is
plotted: when the enrichment payload's boundaries no longer match the chart's
own interval, that interval contributes nothing rather than a number for a span
nobody drew. A window whose read has not certified, or whose row has no
verified billing link, prints no numbers at all.

There is no account-level recorded-activity line any more, and no per-card `[i]`
trigger. One shared legend below all provider cards explains the monitored
figure — that it is the consumption observed within the displayed period — that
tokens and cost are recorded provider activity whose API-equivalent cost is not
the subscription charge, and what the measurement dots, amber runway dashes and
green reset mark mean. No marker glyph stands in for that definition: each
header's monitored atom carries the legend's own sentence as its title and
points at the legend line with `aria-describedby`, so the meaning reaches both a
pointer and a screen reader without a second copy of the sentence inside every
card.

Two reads, two speeds. `usage()` stays the chart read: stored quota history
only, no analytics seam, no importer, immediately paint-able (6–17 ms on a copy
of the owner's history). `usageActivity()` is a new read with its own snapshot
key (`usageActivity\0\0<range>`), HTTP `GET /api/v1/usage/activity?range=`, RPC
`usageActivity`, and the native adapter — so a cold analytics worker (10+ s
first scan) can never hold up, invalidate or re-trigger the charts. It is an
analytics-fed key: it refreshes when the Usage range changes, when a quota
observation lands or imported history changes, and on an analytics generation
notification — regardless of the view scope, because Usage signals the quota
scope and would otherwise never see the generation that certifies its span. A
generation notification re-derives only the `usageActivity` keys that are
already loaded (no timer, no polling, no read for a page that was never
opened), and the emitted `sessions.changed` reruns only the route's enrichment
query in both the browser shell and the native panel — never the chart read and
never quota. The client re-joins it across host RPC timeouts like any other
analytics query.

In-flight work is versioned by the usage-history invalidation counter, exactly
like the chart read: an enrichment read that started before an observation, an
import switch or an imported-history delete is never joined, painted or cached,
and retries instead. That is what keeps a deleted import out of the next
payload.

Two paths do not retry, so they are fenced instead. A background derivation (a
generation notification re-deriving a loaded enrichment) that read the history
before the latest invalidation neither caches nor publishes its result: the entry
stays stale and the next read recomputes, so a derivation that counted the
deleted rows can never write them into the cache as fresh. And a failed
foreground read never falls back to a payload computed under an older history
version — that payload is last-good at most — so the failure surfaces instead of
painting deleted data. The delete's event carries the scope `usage-history`, and
a client that sees it while the view is still showing an enrichment drops that
payload: the recorded sections show their loading state until the replacement
lands. The chart read is untouched by that drop and keeps its own retained
payload and its own refresh token.

Query bounds stop at the read time. A `current` chart projects an open window to
its future reset, and nothing has been recorded after `now`, so the activity
query is clamped while the chart's axis keeps the projection; the clamped
interval's totals still map to the chart interval by ordinal. Without the clamp
a 5h window resetting later that day made the whole provider group's recorded
activity unavailable, because the worker can only certify history its index
already reaches.

Imported Claude Code / Codex activity moved with it. On the owner's history with
imports enabled (11,253 imported invocations) the chart read had grown from
6–15 ms to 47–114 ms purely from `queryImportedActivity`; out of that path it is
14–23 ms warm and 19–38 ms cold on the same 16.9 MB store, and the imported
sections now arrive with the enrichment. Import status (`imports`) stays in the
chart snapshot because it is cheap.

The last known enrichment is persisted, because in-memory retention only spans
one page lifetime. `usage-activity.json` in the product's private state
directory keeps one derived snapshot per range
(`src/gui/usage-activity-retention.ts`): it is rebuildable at any moment, holds
nothing the payload does not already carry (account keys, provider ids, token
stacks, model ids), and is never quota history. It holds one total per window,
not every elementary interval — a week of the owner's polling is seventeen
thousand intervals and over four megabytes, while the first paint needs one sum
per window; the file measures 8–41 KB across the five ranges and reads back in
about a millisecond. The enrichment write completes before its read resolves, so
the next cold open is served. On an open, the snapshot service seeds its own
cache entry for that range from the file, marked `stale`, which is exactly the
last-good path it already has: this caller is answered at once, the enrichment
read runs once in the background, and its commit emits `sessions.changed` so the
client re-reads the fresh payload. A host that never opens Usage never touches
the file, and a missing or unreadable one is simply no retained payload.

One payload, one moment. A card whose part of the enrichment could not be
certified — its provider group's worker answer failed, was misaligned or did not
cover its span — keeps the numbers its last certified read recorded, stamped
`retainedAtMs`, instead of going blank while a sibling card prints numbers. The
payload's `stale` marker and its per-card `retainedAtMs` both mean "last known":
the card keeps its tokens and cost, shows the existing inline spinner beside
them, and, when the read failed, names that with the existing
`Recorded activity unavailable` note. A card with no numbers at all names the
failed read for the same reason. The header's interval fence is unchanged for a
fresh payload — an interval list that matches nothing describes another read,
never a zero — while last known numbers are the window's own totals by
definition, so they are summed as they stand.

Scope rules. Activity is queried once per provider group, over the union of
that provider's card window axes plus their interval boundaries, so a step is
counted once no matter how many overlapping quota windows cover it, and each
window's header total is the sum over that window's own intervals only. Every
recorded total is **provider-scoped**, because OpenCode records activity per
provider and a recorded step carries no credential or account: nothing in the
analytics data can be verified as this card's own account, so no number is
labelled as this account's. `UsageActivityScope` keeps its `account` member in
the contract, but the host never emits it; presence spans (D8) say only that no
rival was observed, which is not account identity, so they no longer decide a
label. Imported harness activity has no verified account identity either, and
the owner's grouping decision is per provider, not per harness: the activity of
the harness that bills a card's provider (Claude Code into the Claude Agent
card, Codex into the OpenAI card, `USAGE_HARNESS_QUOTA_PROVIDER`) merges into
that card's own recorded total and its one model list, over the same elementary
segments the worker read answered and with the store's ownership exclusion, so
an OpenCode Agent step that also appears in a Claude transcript is not counted
twice. With several accounts of one provider, every card counts the harness
tokens of its own span (an accepted edge case), and an import no card of its
provider exists for keeps its own harness section. A small muted note under the
card header names only the sources that actually contributed ("Includes OpenCode
and Claude Code history"), so the merge never hides where a number came from; an
enabled harness whose read failed leaves the card on the sources that answered
and appends an honest "could not be read" note instead of a silent absence.

Per-row eligibility, reused from the attribution map. Interval totals are not
the card's totals copied onto every row: each window row is narrowed by
`attributionScopeForRow(providerId, rowKey)` — the row's runtime provider ids and
its model scope. A row with no proven billing link (OpenAI `window:code_review`,
an unknown Antigravity family) carries no interval totals at all; a model-scoped
row (`named:Fable weekly`) keeps only the models it bills and drops tokens whose
model was never recorded. A row's provider ids may also be time-bounded: each
id names the period it bills, the read adds those edges to its segment
boundaries, and a row is filtered per segment, so a chart interval that
straddles an edge still splits between the rows it bills. Mistral is the one
card that needs it. Vibe used through ACP (OpenCode provider `vibe-agent`, any
host) always bills the Vibe subscription allowance; OpenCode's `mistral`
API-key activity billed that allowance until the owner's split took effect on
2026-12-01T00:00:00Z, and from that instant bills the Studio API budget row
only — so one recorded step feeds exactly one Mistral row, and the row the
other period bills reports a measured zero rather than the sibling's numbers.
No model id decides this: Vibe routes `zai`/`deepseek`/`mistral` models, so only
the runtime provider id and the instant do. Cardinality: the card total still
counts each step once, and a step that several rows of one card can bill is
shown on each of those rows (they are separate quota meters), never added twice
into a card total.

Missing is not zero. The enrichment reports `not-recorded` (no provider mapping
for the card, or an imported-only series), `unavailable` (no worker, uncertified
`coverage.complete`, misaligned or rejected worker answer) or `recorded`. Any
state but `recorded` omits the numbers entirely — the header shows its title and
chip and nothing else, never `0 tokens` or `$0.00`, and never a loading or
failure sentence. The per-interval tooltip still names that state, because there
a missing number needs a reason. A recorded total with `incomplete` pricing
prints as a lower bound (`≥ $8.42`); tokens whose model identity was never
recorded are counted beside the named stack as `unidentifiedTokens` and are
never summed into a `CostedTokens.total`, so the named stack always adds up.

The tooltip matches each of the step's intervals by ordinal and then re-verifies
the bounds, because the chart and the enrichment are two reads generated moments
apart. A failed match shows a neutral "Recorded activity unavailable" instead of
"No recorded activity" — the mismatch proves nothing about that step — and a
window the enrichment lists no totals for says nothing at all. Only an
enrichment that certified the span and returned the step's matching intervals
may say a step recorded nothing. A step that matched no interval at all says
nothing either, because an empty step span was never read as zero activity.

The step tooltip lists what its intervals recorded per model: the merged token
count of one model across them, and that model's API-equivalent cost in the
window header's notation (`claude-opus-5-5 · 1.2M tokens · ≈ $0.40`, `Unpriced`,
`Free`, `≥` once part of it is unpriced). The `+N more` line carries the same two
numbers for the models the limit left out, models are merged by identity so a
model is never printed twice, and the rows still add up to the step's own token
total. Never a share of the observed change, never an effort breakdown: that
allocation stays deferred (D7.2).

Totals only: no model breakdown rows, no per-model burn estimate. Tests pin
`tests/gui.usage-activity-service.test.ts` (isolation, provider-only scope,
per-row eligibility, dedupe, partial pricing, unavailable states, the read-time
clamp on a future-ended window, the harness activity each interval carries),
`tests/ui.compact-activity-cost.test.ts` (the per-model line notation), the D13
DOM cases in `tests/gui.usage-dom.test.ts`
(per-window header totals summed from that window's intervals, an uncertified
card printing none, the shared legend and the absent per-card trigger, tooltip
rows, charts paint while enrichment loads, enrichment failure leaves charts
intact, re-join, a failed interval match, a row with no billing link, dropping a
superseded enrichment, an analytics generation rerunning only the enrichment),
`tests/gui.snapshot.test.ts` (the enrichment's own key, its invalidation guard and
the generation re-derivation), and `tests/gui.usage-read-isolation.test.ts`
(enrichment is the only read that creates analytics).

### Chart marks and inspection on the quota plot
Marks are counted in steps, and what one step is comes from the window the plot
belongs to. `src/ui/usage-step-grid.ts` decides it from the window's own typed
metric (`AccountingMetric`) and, where a payload carries none, from its
provider-owned row key; a display label never decides it, and neither does the
array order.

| the window | one step | step edges |
|---|---|---|
| a window of a day or less — `five_hour`, `hour`, `day` | one stored reading | the readings themselves |
| a weekly window — `week`, `weekly` | one five-hour session | the card's own 5h window, else fixed 5h steps from local midnight |
| a monthly window — `month` | one week | the card's own weekly window, else Monday 00:00 local |
| any other row — aggregate, component, named, `year` | the width ladder | clock steps, sessions, weeks or months, whichever still gets its room |

A window of a day or less is read per poll. Every stored reading is its own line
vertex, its own hover stop, its own keyboard stop and its own tooltip: its value and
its change since the reading before it, with the recorded tokens, cost and models of
the interval that closed there. Nothing is averaged, merged or smoothed out — the
polls are the detail that plot exists to show.

A weekly plot is read in the five-hour sessions the card's own 5h window recorded,
and a monthly one in its weeks, so a long plot marks the sessions that actually ran.
An epoch opens on the first reading of the run or on a proven reset instant and
closes at the provider's reset, at its own length, or where the next epoch starts,
whichever comes first; a stretch with no session (the app was not running) produces
no step and no mark. A card that reports no such window falls back to the calendar:
five hours counted from local midnight, weeks opening Monday 00:00, months on their
first day — all in the chart's own zone, so a DST change never moves a boundary off
local midnight.

None of those three steps escalates with the plot's width: a narrower card paints
fewer dots, never coarser steps.

Only a row that is no quota window at all — an aggregate, a component, a named
budget, a year — keeps the width-driven ladder of `src/ui/usage-step-grid.ts` and
the clock table of `src/ui/usage-time-step.ts`, because such a row has no unit of
its own to be read in. There the step is the finest of one five-hour session, one
week and one calendar month that still leaves room to paint a mark; up to a day of
axis it steps by the clock instead — 15 minutes on a 5-hour axis, an hour on a day.
"Room" is twice the painted mark: at the shipped 850-unit plot a week of axis gives
a session 25 units, a month gives it 5.7 (so the plot steps by week, 192 units), a
year gives a week 16 units, and two years give a week 8 (so the plot steps by
month, 35 units). Clock steps are aligned to the chart's own zone and a clock
step's label prints its own length, so a DST-shortened day reads `23 h` instead of
pretending to be 24. The ladder is a pure function of the axis span, the plot width
and the windows the card reports, so the same payload always yields the same grid.

On a stepped grid each step that holds a reading carries exactly one mark, on the
reading that closes it; a step with no reading keeps no mark and the line still
crosses it. A reading grid gives every reading a mark of its own. Either way a dot
is skipped only where it would come closer than `USAGE_TIME_STEP_MIN_WIDTH` to the
one before it, and never for the newest reading or either side of a break or a
conflict, where the mark is the only evidence left; the first reading of a run is
the line's own start and needs no mark of its own. Skipping a dot never skips a
step: that reading stays a hover stop, a keyboard stop and a tooltip of its own. A
mark is never invented — it sits on a stored instant, and where a value was held
across several steps the plateau keeps one mark. A mark's ring is drawn in the
plot's own surface colour — one `--qg-usage-stage` value shared by the plot and its
rings — so it knocks out the line under the dot instead of adding a halo lighter
than the plot.

Hover and the keyboard inspect steps, not intervals. A step's change of allowance
is what its closing reading measured against the reading before the step, so the
per-step changes partition the window's observed burn and no change falls between
two steps; the relation that enters a step is part of its state, which is why one
step names a reset and the step after it a monitoring gap. Because the idle stretch
between two sessions belongs to no step, a reset inside it is named by the session
it followed and by the one it opened — the first still reports the change it
measured before the reset, the second has no comparable reading to measure from.
A relation that follows a reading is the next reading's incoming one and is named
there; only the newest reading, which has no step to hand it to, keeps the reset or
gap that follows it.

The tooltip names the step's kind and span — `5h session · 1 Dec 09:00–14:00`,
`Week · 1–7 Dec`, `Month · Dec 2026`, or a single reading's own `1 Dec 10:00` —
then the step's recorded tokens and API-equivalent cost, summed over the intervals
that closed inside it and merged per model; a percentage change is never allocated
to a model (D7.2). Keyboard stepping moves one step at a time, and the
screen-reader sentence names the span and its length (`1 Dec, 6 hours, Remaining
58.00%, …`, `5h session, 1 Dec 09:00–14:00, …`, `Week, 1–7 Dec, …`, `Month, Dec
2026, …`, `1 Dec 10:00, Remaining 64.00%, …`) before the numbers.

### D14 Analytics storage: `analytics.sqlite` (recoverable)
The Analytics worker's compact index and warm presentation cache move from
`analytics-v3.json` and its `.presentation.json` sidecar into
`<private state dir>/analytics.sqlite`. The owner decided to integrate this in
v1.4.0. It is derived data, rebuildable from the OpenCode database, and fully
separate from `usage-history.sqlite`: it never opens, rebuilds or removes
Usage history, and a schema change drops and rebuilds only its own tables.

- Checkpoints write the engine's marked changes inside `BEGIN IMMEDIATE`.
  A writer that another process overtook (`(epoch, revision)` fence)
  reconciles the stored rows to its own state instead of rewriting them all.
- Legacy JSON files are migrated once and removed only after a committed,
  count-verified SQLite index exists; the JSON writers are gone, the decoders
  stay for migration.
- JSON remains for settings, configuration, pricing catalogues and the small
  provider quota caches; live Cache Observer state stays in memory.
- Usage activity reads do not hydrate the full Analytics model. Unless that
  model is already current, they use a scoped model built from the compact
  index from the query's first hour on. Ownership, effort, pricing,
  unidentified and unmatched counts, and coverage are as in a full hydration.
  A 30-day read after restart takes about 1.4 s and 0.72 GB peak RSS, against
  2.6 s and 1.35 GB before. Model attribution is still deferred to v1.5.0
  (D7.2). D13's recorded-activity enrichment is the read that goes through this
  path, so it builds a scoped model rather than hydrating everything; the quota
  chart read never touches it, and Usage quota charts do not depend on
  Analytics at all.

Layout, migration, recovery, limits and measurements:
[`docs/performance/storage.md`](docs/performance/storage.md).

## Provider capability matrix

### Polled providers

Per-provider facts for the two subscription-quota providers added in v1.4.0.
Both are ordinary `QuotaProvider` entries: they are polled by the existing
quota collector on its configured cadence and TTL cache, and add no timer,
loop or scheduler of their own.

| Provider | Polled | Quota windows | Reset precision | Identity source | Attribution eligibility |
|---|---|---|---|---|---|
| Mistral Vibe (`mistral`) | Yes — one `/v1/billing/budget` read plus one `/v1/billing/subscription` read per credential per fetch, 3 s short timeout; one extra `/v1/whoami` identity read (then the console `/api/vibe/whoami` read when it proves nothing) per credential whose identity is not yet proven, in the same fetch, only while more than one credential is read | No typed window: the Vibe budget is a `named:Vibe budget` `budget` row (the subscription allowance), plus a `named:API budget` budget row whenever the platform reports an `api_budget` object with a positive `initial_budget`, or pay-as-you-go billing is enabled on that object or on the subscription (a zero limit with no PAYG stays hidden) | `exact` — the platform's `reset_at` RFC3339 instant; no reset when it is absent or unparsable | sha256 fingerprint of the credential (never the plan, label or source): one account for one key. Each source is read the way its owning tool resolves it — `MISTRAL_API_KEY` shadows `<VIBE_HOME>/.env`, and OpenCode contributes **every** saved `mistral` API-key login, active or not. Mistral bills the organization (keys are Workspace-scoped and use the organization's plan and PAYG settings), so the budgets are the organization's and several keys of one organization report one subscription. The budget payload carries no account id at all; `GET /v1/whoami` is the one documented read that does,  so it supplies `organization.id` (the budgets' owner) with `customer_id` as a kind-prefixed fallback. A key that reports only a billing customer joins the **single** organization whose own read reported that same customer id (`/v1/whoami` stated the link for that organization's key); when two known organizations claim one customer, or none does, the customer-only key keeps its own fallback group, and an organization group key only ever comes from an organization id a credential itself reported, so two known organizations are never merged — directly or through a customer-only key. Grouping uses those ids only, from this cycle or remembered for that same key fingerprint (a key never changes organization; forgotten on removal or rejection): matching values, labels and array order never group anything, and a credential whose identity read failed is its own account. The grouped pair is presentation-only — one shown card per billing group, the others keep their own card ids, rows and recorded history, marked `duplicateOfSourceId`/`presentation.duplicateOf` and hidden on Quota, the native panel, the session-header rings and tokens, notifications and the Usage account list (Settings and diagnostics still list them). Shown-card preference: a successful read, then a credential that reports a budget at all, then the one reporting the Studio API budget, then the active OpenCode connection, then `env` → `vibe_dotenv` → `opencode.db`, then the stable source id — a sibling whose budget is momentarily absent can never hide the one that has it. Rows display as `Vibe` / `Studio` with unchanged row keys | Recorded-activity attribution: Vibe through ACP (`vibe-agent`) always bills the Vibe budget row, and OpenCode's `mistral` API activity bills it until 2026-12-01T00:00:00Z and the API budget row from that instant on, so a recorded step never lands on both rows |
| Antigravity CLI (`antigravity-cli`) | Yes — one `agy --version` probe (gate: >= 1.1.11) then one `agy --output-format json -p "/usage"` read per fetch, 30 s timeout that kills the child | The buckets the CLI reports (`weekly`, `5h`), each keyed by the CLI's own bucket id (`gemini-weekly`, `3p-weekly`, `3p-5h`, plus the inferred `gemini-5h` — see the header-rings note below); no typed window semantic, so two weekly buckets never collide. A row label names the model group the bucket id starts with (`gemini` → Gemini, `3p` → Claude/GPT) plus the reported window, never the row's order, so the two weekly rows stay distinguishable; an undocumented prefix keeps the window label alone. The card lists its rows by model group and shorter window first (Gemini 5h, Gemini Weekly, Claude/GPT 5h, Claude/GPT Weekly), never in the order the CLI printed them. The native session header rings every reported window while the card reports three or fewer and only the two five-hour buckets once it reports four or more, so a weekly window never substitutes for a missing five-hour one; ring order is the card's own effective row order (the saved `dashboard.rowOrder` applied over the card's default order), so the account observed so far rings Gemini Weekly outermost, Claude/GPT 5h in the middle and Claude/GPT Weekly innermost on three reported windows, and `gemini-5h` outermost with `3p-5h` innermost on all four; visibility is applied before packing, so the shown rings start at the outermost track and leave none empty | `exact` for reported timestamps; absent when the CLI reports `1970-01-01T00:00:00Z` (no reset scheduled) or no timestamp | None is proven: the CLI output carries no account identity, and the local `google_accounts.json` "active" field is not proof, so this source is its own card and is never linked to `google-agy`. No plan is shown either: the payload reports quota buckets only and documents no plan field | None — the CLI's own `/usage` read carries no account identity, so no recorded activity is attributed even though the card now claims the `agy` and `agy-cli` routes (the Antigravity bridge and the CLI-backed provider, both spawning `agy`): a route mapping says which quota source is relevant, never which account a recorded step used |

Notification eligibility follows from those row shapes:

- Mistral Vibe's budget rows are `budget` rows, so they are outside the
  `quota`/`rate_limit` low and exhausted policy (the same outcome as OpenCode
  Zen's monthly budget row), and they carry no typed window, so no reset
  notification is derived from them.
- Antigravity CLI rows are `quota` percent rows, so low and exhausted
  notifications apply; they carry a provider row key rather than a typed window,
  so no reset notification is derived from them.
- Neither provider gates auto-resume: both registrations declare no auto-resume
  binding, so their routes are rejected before the live probe.

### Opt-in history import

| Harness | Structured data imported | Priced activity | Quota observations | Ownership exclusion |
|---|---|---|---|---|
| Claude Code | assistant token counters, model, timestamp; `message.id + requestId` dedupe | yes, provider `anthropic` | none (transcripts carry no rate limits) | session + message UUID hashes from OpenCode Claude Agent native ids |
| Codex | `token_count` totals/deltas, model, effort, rate limits | yes, provider `openai` | `codex-import` series from `rate_limits`, 5h/7d semantic or named windows, exact/estimated reset precision | not needed: OpenCode writes no Codex rollouts |

Import limitations:

- Settings-only: the import switches and the per-harness "Delete imported
  history" action live on the Settings page; the Usage view has no import
  controls.
- Codex `.jsonl.zst` archived rollouts are skipped; only plain `.jsonl` is read.
- Imported Codex rate-limit runs are written by a synthetic `codex-import`
  cycle with no linked live polling, so intervals between them render as
  unobserved rather than continuous monitoring.
- Toggling an import off and on resumes from the transactionally committed
  per-file cursors and reads only what was appended while it was disabled. A
  fresh opt-in, a deleted history, a truncated or rewritten source, or an
  unreadable cursor still re-reads from offset 0. Imported invocations dedupe
  by key, and repeated Codex rate-limit points are idempotent under the
  stored-sample policy: an exact `(series, measuredAtMs, value)` replay is a
  no-op, never a second point.
- Imported activity is counted inside the recorded total, the one Usage
  breakdown and the interval totals of the card its harness bills, while
  `UsageSnapshot.importedActivity` still carries the sections for imports no
  such card exists for; it is never merged into OpenCode attribution weights or
  estimated burn, and Codex activity is included.

### Imported Codex history in the OpenAI card

The OpenAI card the view shows is the account's, not the importer's. Imported
Codex rate limits are OpenAI readings of that account, so the host snapshot
builder presents them inside it (`src/gui/usage-service.ts`, `buildAccounts`).
Owner decision: *merge all usage into one for now*, so every import scope lands
in that one card:

- The first live OpenAI account in the existing order is the card. A window
  both sources describe by the same semantic **metric** — never by row-key text,
  because the poll appends the row's result discriminator
  (`window:five_hour|rate_limit:percent`) and the importer stores the bare key
  (`window:five_hour`) — is **one** chart over both, ordered by time, and the
  live row keeps the window's identity (row id, label, metric). Windows only the
  import recorded (`named:` Codex limits) stay additional charts in the same
  card, and an identical named window from another scope is one chart too.
- With no live OpenAI account, the first import scope *is* the OpenAI card. It
  takes the provider's normal label and mark (`getQuotaProviderDisplayLabel`),
  its card id and stored rows unchanged, and the neutral hash account label,
  because no live card names the account.
- With more than one live OpenAI account the merged card still claims no
  account: its recorded activity stays provider-scoped, exactly as OpenCode's
  own provider-wide activity already is.

This is presentation only: rows, run ids, conflicts and the store schema do not
change, and nothing is migrated or deleted. Each point keeps the source that
recorded it (`UsagePoint.source`). An imported reading whose value contradicts the account's
own run over the same span becomes `UsageConflictPoint` evidence at the start of
the overlap, so the derivation marks the span uncertain instead of measuring
consumption across the disagreement. An imported reading the account's own run
already covers with the same value is dropped: it is the same measurement, not a
second step. Capacity/plan keys are compared only within one observer, because
two observers hash different inputs for the same plan.

The card's collapsed **Usage breakdown** is then one merged list for the
provider: its summary carries the card's recorded total (the local recorder's
steps plus the Codex history of its span, per `USAGE_HARNESS_QUOTA_PROVIDER`,
see D13 above), and its rows are one per model — tokens, API-equivalent cost and
step count — with models merged across harnesses by identity and no effort
sub-rows or quota shares. The muted note under the header names the sources that
contributed. A window only the import recorded resolves its billing scope under
the card's own provider, so the importer's `codex-import` id never becomes a
provider identity of its own.

Usage history for the new providers: Mistral Vibe budget rows are recorded
when the platform reports `reset_at` (D11 budget rule); Antigravity CLI quota
rows are recorded like any quota row. A Mistral card that is not shown because
another card represents the same billing organization is still recorded under
its own card id, so its series is never deleted, merged or relabelled; the Usage
account list simply renders the billing account once while the marker stands.
Neither harness's local sessions are imported in v1.4.0 (deferred, below).

## Owner decisions (v1.4.0)

- Native Usage tab keeps imported/derived state in memory only; no extra
  native persistence.
- Per-harness "Delete imported history" action in Settings (D10.3).
- Multi-account history uses presence spans (D8.1) rather than a provider-wide
  ambiguity switch.
- Stale-but-covered intervals stay attributed; only uncertified activity
  coverage makes an interval `activityUnavailable`. (Superseded in v1.4.0 by
  the D7.2 deferral: the Usage view no longer reads activity *for attribution*.
  D13 reads recorded tokens and cost in its own read instead.)
- Model attribution is deferred to v1.5.0 (D7.2): the Usage view reports stored
  history without attribution rather than waiting for the analytics worker.
- Budget rows are recorded in Usage history only when they carry a scheduled
  reset (D11); prepaid balances without a reset are not.
- Orphaned analytics snapshot `*.tmp` files are reclaimed on load in v1.4.0.
- Performance fix `a3762d56` (analytics warm reopen) is **not** merged: the fair
  3-way benchmark measured warm reopen medians of 166.55 ms (v1.3.3), 176.29 ms
  (v1.4.0) and 197.30 ms (v1.4.0 + fix), so the fix did not justify itself.
- SQLite Analytics storage (D14) is integrated in v1.4.0. Its warm Project
  reopen is about 30 ms slower than the JSON baseline; that is accepted, and
  already-fast UI paths are not optimized for benchmark percentages. Provider
  quota caches stay JSON.

## Deferred (not in v1.4.0)

- Model attribution in the Usage view (D7.2): the analytics activity read made
  opening Usage time out behind the worker's cold index scan, and activity from
  other harnesses carries no quota account identity. `usage-attribution.ts`, the
  worker `activity` command and the `importedActivity` sections remain, now
  folded into the provider card that owns them, or shown standalone where no
  single card can claim them.
- Mistral Vibe and Antigravity CLI local session import.
- Analytics queries executed in SQL (filtering history by range or scope in
  the database instead of loading the whole index into memory) and selective
  loading of single warm presentations. Both need engine changes; see
  "Deferred" in `docs/performance/storage.md`. (Moving Analytics persistence
  itself to SQLite is no longer deferred: D14.)
- Deriving a window start from a known window duration when no reset was
  observed (the current axis starts at the first observation or at an exact
  proven reset).

## Accepted risks

- An account switch inside a single Codex session that carries no
  `creator_account_id` is not detected: the session is one unknown account.
- First-evidence lag: a newly configured account becomes a rival only from its
  first recorded success or interruption (D8.1), so intervals in the cycles
  before that may still be attributed to the previous sole account.
- External use of the same subscription outside OpenCode is never excluded;
  the UI discloses that attribution is an estimate.

- Antigravity CLI Usage history shows observations but never consumption
  (D6.1) until the CLI exposes an account identity or change signal.
- While an Antigravity CLI window is unused the CLI reports its reset as
  "now + window length", so each poll stores a new run (no burn, no false
  reset); it stops once the window starts.
- An Antigravity CLI bucket is the CLI's report, not an entitlement: a real
  free-account read listed the third-party `3p-weekly` and `3p-5h` buckets at
  100% with no scheduled reset, while the docs grant third-party models to paid
  plans only. The payload cannot distinguish "unusable on this plan" from
  "available but unused", so those rows stay and no availability is claimed.
- No Antigravity plan label is shown, because no plan field exists to show: the
  reader takes the bucket groups only, real output named no account or plan, and
  the documented `/usage` payload defines none. Remaining quota never becomes a
  plan claim in either direction, so an unknown plan stays unknown.
- The Claude Agent usage endpoint is account-scoped and shared with every other
  Claude client on the same login. Requests from outside this plugin cannot be
  seen or spaced, so a 429 remains possible; the card keeps its last
  measurement and a cooldown deadline (D12) instead of losing the rows.

## Open product questions (owner)

- Q1 — the owner feedback sentence "There is no …" was cut off; it was not
  interpreted and needs the owner's completion.
- Q2 — the "Current" range label change is pending owner confirmation.
- Q3 — continuity tolerance (D5) is a technical choice (2× poll interval).
  Owner may prefer a different presentation rule.

## Progress log

- A: investigation complete; plan recorded.
- D1: privacy-minimal Claude Code and Codex history parsers plus incremental
  readers added (`src/lib/{codex-history,claude-code-history,usage-import,
  claude-transcript-usage}.ts`).
- D10 part 2: settings flags, schema v2, importer scheduling after live quota cycles,
  host-native exclusion capture, Codex rate-limit series, imported activity
  query, and privacy/restart/dedupe/exclusion/pricing tests added.
- External review fixes: certified analytics activity coverage; uncertain reset
  boundaries and exact-reset axis start; explicit failed/missing polling
  evidence overrides continuity tolerance; per-session unknown Codex import
  accounts with neutral "unknown account" labels; presence-span D8 eligibility.
- Usage redesign finished against owner feedback; Mistral Vibe and Antigravity
  CLI providers added with golden row-id, visibility and notification tests.
- Budget-with-reset history, orphaned analytics temp cleanup, and per-harness
  delete of imported history merged; integrated `pnpm verify` and Windows
  platform suite run on `feat/v1.4.0`.
- Review round (Oracle architecture + security, both fix-first) resolved:
  coverage changes now notify and re-derive an open Usage page; attribution
  requires certified coverage; preceding-run conflicts keep the current axis
  off an exact reset; AGY five-hour attribution keys match `five_hour`; a
  per-harness `import_generation` fence stops another process from restoring
  deleted imports; Antigravity CLI errors are fixed messages, relative PATH
  entries are skipped and symlinked binaries resolve; Mistral keys are
  syntax-checked, transport errors are fixed messages, diagnostics carry no
  paths, redirects are refused, dotenv parsing is last-assignment-wins, and the
  registration lists only the credential sources actually read.
- Deferred hardening: a per-install HMAC for the Mistral credential identity
  (needs a card-id migration); pre-fix development databases may hold a shared
  `codex-import:unknown` series without thread provenance (no released build
  wrote it).
- Final acceptance round: Antigravity CLI account continuity (D6.1) with a
  two-account regression test; error toast keeps the dark raised surface (the
  library critical surface is near-white in the light scheme, 1.6:1 → 12.8:1);
  the synthetic smoke links one Usage window to a quota row with a runway so
  the projection line is visually verified. Live provider acceptance: the
  official Antigravity CLI read succeeded (3 buckets, exact Gemini weekly reset,
  no account identity in the output, separate provider-scope card); Mistral Vibe
  had no readable credential on this machine (no `MISTRAL_API_KEY`, no
  `~/.vibe/.env`, no stored OpenCode key), so personal Pro budget acquisition is
  unverified live.
- Antigravity CLI row labels (acceptance follow-up): the CLI reports `weekly`
  for two model groups, so the card rendered two indistinguishable "Weekly"
  rows. Every row now names the model group its bucket id starts with plus the
  window (`Gemini Weekly`, `Claude/GPT Weekly`, `Claude/GPT 5h`); row keys and
  row ids are unchanged (`named:gemini-weekly`, `named:3p-weekly`,
  `named:3p-5h`), pinned by a golden row-identity test, and the declared
  Settings controls use the same labels. Documentation basis: the `/usage`
  command page lists "Gemini models" and "Claude and GPT models" groups that
  each share a weekly and a five-hour limit, and the plans page lists free and
  Google AI Plus accounts with a weekly Gemini quota only, so the third-party
  buckets are reported but not proven usable on this account. No plan label was
  added, and no live provider read was run for this follow-up (mocked CLI output
  only).
- Antigravity CLI header rings (acceptance round 3, superseded in round 4): the
  two five-hour windows were the only primary references, so the only account
  observed so far (which reports `gemini-weekly`, `3p-weekly` and `3p-5h`) drew
  one ring and left the outer track empty. The Gemini five-hour bucket id
  follows the observed `<model-group>-<window>` pattern but is inferred and
  unverified: the official `/usage` command page describes the two per-group
  limits without naming the machine-readable bucket ids, and the only public
  source that spells them out is a third-party integration
  (github.com/MiaAI-Lab/m3code PR 27). Round 4 replaced the fixed two-ring set
  with the conditional membership described in the provider matrix above.
- Release blocker: the Usage view timed out behind the analytics worker's cold
  index scan (~130 s observed: 499 at the 60 s RPC timeout, client re-join).
  Attribution deferred to v1.5.0 (D7.2); `usage()` reads only stored history and
  never takes the analytics seam. Regression tests pin that no analytics service
  is created for any range and that burn, points and links are unchanged.
- Claude Agent refusal round: a refused usage attempt (429/5xx/network/timeout,
  or a cooldown/busy skip) now keeps the login's last valid measurement
  (`retainedQuota`) and the provider reports it beside the failure, so the card
  is retained/stale with `retrying in …` instead of a bare provider-level error.
  The measurement keeps its own observation time, a credential rejection still
  drops the rows, `quota-state` never serves the error-bearing snapshot from
  cache, and the usage recorder stores a `retained` interruption. Documented
  external limitation (D12): other Claude clients on the same account are not
  observable.
- Acceptance round 2 integration: Usage keys are no longer waited on,
  invalidated or re-derived by analytics generation notifications or the
  analytics tick (`isAnalyticsKey`); `quota.changed` is their only refresh
  signal. Usage on the combined build reads in 6–15 ms for every range against
  a copy of the owner's history (Bun and Node, cold and warm, no worker).
  Mistral reads one credential per owning-tool slot (one subscription, one
  card); Native session-slot rings added for Mistral (Vibe) and Antigravity CLI
  (three independent windows); Usage chart hover, smoothing, green resets,
  compact `%` changes and runway on direct `/usage` navigation.
- Acceptance round 3 (Mistral identity): the previous round's decision — read
  only the active OpenCode connection because the billing payload carries no
  account id — was wrong about the platform, not about the payload. Mistral
  documents that budgets belong to the organization and that keys are
  Workspace-scoped, and it documents `GET /v1/whoami`, which returns
  `organization.id` and `customer_id` (documented as a billing-customer id, not
  an organization id) for the calling key. The provider therefore reads every
  saved `mistral` login again and collapses same-organization keys for
  presentation through that documented identity, inside the existing poll cycle:
  one shown card per organization, every credential still measured and recorded
  under its own card id, and the hidden duplicate marked rather than merged. The
  owner-proposed fallback heuristic (three consecutive matching cycles with one
  shared usage change, persisted streak state) was **not** implemented: it was
  gated on the identity question being unanswerable, and a value-based match can
  never distinguish two organizations on identical plans. Two keys whose
  identity read fails stay two cards, which is the previous, safe behaviour.
- Acceptance round 3 · recorded activity beside the quota (D13): recorded token
  totals and their API-equivalent cost are now shown as independent observed
  quantities, per card for the selected range and per inspected interval in the
  tooltip, from a new `usageActivity` read whose snapshot key is analytics-fed.
  The chart read stayed a stored-history read: 9–18 ms warm and 13–42 ms cold on
  a copy of the owner's history, `activityCalled: false`, no imported activity.
  Importing moved with it — on the imports-enabled copy (Claude Code 3,902 steps
  / 700.6 M tokens and Codex 362 steps / 30.6 M tokens in the 7d window) the 7d
  chart read is 17–21 ms where it had been 47–114 ms. Every card was labelled
  from the D8 presence spans at first (account-scoped while the account was its
  provider's only observed one); that claim is withdrawn in the D13 review round
  below, because a presence span proves nothing about the credential a recorded
  step used. Imported activity keeps its own harness-scoped sections, and missing
  or partially priced data renders as a state or a `≥ $8.42, partly unpriced`
  bound instead of zero. `pnpm verify` passes: 416 test files / 7,046 tests passed
  (53 skipped), four-surface suite 5 passed, `dup:check` clean. Screenshots at
  1440, 1070 and 390 px against the synthetic smoke server (provider-scoped,
  account-scoped with partial pricing, unavailable, and both imported sections).
- D13 review round: the enrichment never claims account scope (no verified link
  exists between a recorded step and a card), scopes interval totals by each
  row's reviewed billing scope, clamps its query to the read time so an open
  window's future reset cannot suppress the group, refuses pre-invalidation
  in-flight work after an import delete, re-derives on an analytics generation
  even while the quota view scope is active, and never reads a failed tooltip
  match as "no recorded activity".
- Deletion round: a deleted import can no longer come back through any of the
  three remaining paths. The background derivation is version-fenced like the
  foreground read, a failed read cannot fall back to a pre-delete payload, and
  the client drops the enrichment it still shows when the delete's
  `quota.changed` event (scope `usage-history`) arrives, in the browser shell and
  in the native panel. A generation notification that reaches a tick which is
  already running keeps its derivation scope through the retry, so an
  enrichment refresh is never dropped because a periodic tick happened to be
  busy when every remaining viewer sat on Quota.
- External review of `3915c7ea`:
  - Each card's recorded-activity totals now cover only that card's own axis
    envelope. Accounts of one provider still share one activity read and the
    provider scope, but two accounts with different Current windows no longer
    show each other's earlier or later activity.
  - Mistral keys of one proven organization can each see a different budget:
    a Vibe key the Vibe budget, a Studio key only the Studio API budget. The
    shown card now carries every budget kind it does not report itself, from
    the best-ranked sibling that does, with that read's own observation time.
    A kind the shown card reports is never replaced, and two reports of one
    budget are never added together. The hidden card keeps its own rows and
    history.
  - When `/v1/whoami` proves no identity, the console read the official Vibe
    CLI makes with an API key (`console.mistral.ai/api/vibe/whoami`) supplies
    `customer_id` alone. It carries no organization id, so it can only group
    credentials that have no organization id at all. A proven identity is
    remembered per key fingerprint for the process, with no expiry: a key
    never changes organization. It is forgotten when the key leaves the
    credential set or is rejected (401/403). Failed reads are never
    remembered.
  - An OpenAI window of 2,592,000 s (30 days) is read as the same `monthly`
    row as 2,628,000 s.
  - Review of these fixes: removing every Mistral key now forgets every
    remembered identity, and a card whose own span was never queried (its
    successor window starts at the read time) reports `unavailable`, never a
    recorded zero. Known limit: a borrowed Mistral row is recorded in Usage
    history at the card's latest observation time, not the donor read's own;
    both reads run in the same cycle, milliseconds apart.
- D14 SQLite Analytics final round (PR #42): fenced writes reconcile instead
  of rewriting the whole index; a large WAL is checkpointed without waiting on
  another process's reader; corruption recovery never removes a database
  another process rebuilt; loaded fingerprints are keyed from the compact
  tuple (faster load, and the legacy decoder's cache-missing key collision is
  fixed); the JSON index and sidecar writers are removed (decoders and
  migration kept); multi-process write benchmark added.
- Release-candidate integration round: `origin/feat/v1.4.0` (`d5e57c08`) merged into this branch (`7b88351f`); the only conflict was this file's D13 numbering, so the recorded-activity decision keeps D13 and the Analytics storage decision became D14. Focused integration tests and `typecheck` pass on the merged tree.
- Release-candidate correction · Mistral customer association: a credential that reports both `organization.id` and `customer_id` now links that customer to that organization for presentation, so a Vibe key proven only by the matching `customer_id` joins the Studio key's billing group instead of showing a second card. One organization must claim the customer, and both organizations are never merged; ambiguous or unknown evidence keeps the previous separate cards. The identity cache, the shown-card preference, complementary budgets and per-credential rows, card ids and Usage history are unchanged.
- Release-candidate correction · credential epoch (upstream #504): a credential read now captures the credential epoch when it starts and may change shared state (`credentialFailures`, `pendingResolves`, `lastListError`) only while it is still current. A resolve or `active()`/list() lookup that completes after a login change therefore cannot put the new login on the previous login's one-minute retry delay, cannot clear the new login's own failed-login entry, and cannot unshare or delete the new login's in-flight resolve; the caller that awaited the obsolete read still receives its own outcome. Binding another credential source invalidates the same state, so a read that started under the previous source is neither joined nor published under the new one, and a shadowed binding's removal changes nothing. Documented limit: the shared Anthropic 429 throttle is deliberately identity-free, so a genuine 429 observed for the previous login still holds the endpoint's cooldown for the new one until it expires.
- Release-candidate correction · credential diagnostics redaction: a failed login's detail and a `list()` error now have absolute paths rewritten to `[path]` before they are kept, so `quota status` cannot print a filesystem path that OpenCode put in an error message. Token scrubbing and the one-line/length limits are unchanged, and the display call sites that already redacted paths keep doing so.
- Release-candidate mapping · Antigravity runtime routes: the Antigravity CLI card now claims the `agy` (bridge) and `agy-cli` (CLI-backed provider) runtime ids, verified in both implementations. Attribution stays unknown for its rows, account continuity stays unconfirmed and no auto-resume binding was added.
- D14 database-backed processing round (PR #42): activity reads use a scoped,
  incrementally maintained model instead of full hydration (hour-aligned bound
  for exact sums). Home and Project sum every project and root tree in one
  pass. After a restart the first activity read refreshes at once; a failed
  attempt is retried on the normal interval. No new persisted data or schema
  change; A/B/C measurements in `docs/performance/storage.md`.
- Usage tooltip · recorded tokens per model: the inspected interval now lists
  the tokens each model recorded below its own totals (`claude-x · 1.2M
  tokens`), heaviest first, at most five models plus a `+N more · X tokens`
  line, and tokens whose model id was never recorded stay an `unidentified · X
  tokens` line. The rows are the same recorded entries the interval total sums,
  so they add up to it exactly once, and they claim no share of the observed
  change — attribution is still deferred to v1.5.0 (D7.2). The contract field is
  optional, so a payload without it still parses, and the synthetic fixture
  carries a split that adds up so the smoke dashboard shows the feature.
- Usage card grouping per provider (owner decision: "In usage we group the usage
  per provider, not the harness. We just merge the other harnesses usage to see
  the full picture of the usage."): a card's recorded total now counts the
  imported activity of the harness its provider bills, deduplicated by the
  store's ownership exclusion, and its Usage breakdown is one model list for the
  provider — models merged across harnesses by identity, each row tokens,
  API-equivalent cost and step count, no effort sub-rows and no quota share. A
  muted note under the header names only the sources that contributed ("Includes
  OpenCode and Claude Code history"), and an enabled harness whose read failed
  appends an honest "history could not be read" line while the card keeps the
  numbers that did answer. With 2+ logins of one provider every card counts the
  harness tokens of its own span (accepted edge case), and an import no card of
  its provider exists for keeps its standalone section. The per-harness sections
  inside cards and their placement rule (`partitionImportedActivity`) are gone;
  `standaloneImportedActivity` decides the one remaining standalone case.
