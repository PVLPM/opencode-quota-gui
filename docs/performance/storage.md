# Analytics storage

The Analytics worker keeps its whole model in memory. What it persists is a
checkpoint of that model (the compact index) and a bounded cache of ready
DTOs (the warm presentation), so a restart can serve quickly and catch up
incrementally instead of re-reading the OpenCode database.

Both are **derived data**. Losing them costs a rebuild from the OpenCode
database, never history. Usage history (`usage-history.sqlite`) is the only
irreplaceable store here and is never opened, rebuilt or removed by the
Analytics store.

## Layout

`<state>/opencode-quota-gui/analytics.sqlite`, beside the legacy
`analytics-v3.json` (which exists only until it is migrated). WAL journal,
`synchronous=NORMAL`, a 3 s busy timeout and an 8 MiB journal size limit (see
"WAL size" below for what that limit does and does not bound).

| Table | Contents |
| --- | --- |
| `analytics_meta` | `schema_version`, `store.epoch`, `store.revision`, the index fields (`index.version`, `index.complete`, `index.savedAt`, `index.frontierAt`, `index.sourceCursorAt`, `index.lastFullRepairAt`, `index.sourceSignature`, `index.futureCompletionAt`, `index.sourceIdentity`, `index.extent`) and `presentation.header` |
| `analytics_str` | Append-only dictionary for session, provider, model and variant strings |
| `analytics_occurrence` | One row per occurrence: `ord` (in-memory Map order), unique `message_id`, the fingerprint columns, `updated_at`, variant |
| `analytics_session`, `analytics_project` | Index metadata rows |
| `analytics_presentation` | One row per warm DTO slot (`home:<range>`, `project:["<id>","<range>"]`, `session:<id>`) with a content hash |

Fingerprints are not stored separately. Loading re-interns each occurrence
under `compactFingerprintKey(tuple)`, which is by construction the key the
engine's runtime `internFingerprint` computes (`fingerprintOf` of the row), but
built from the tuple without materializing a row. That cut a 253K-row index
load from about 1.0 s to about 0.73 s (median of 5, synthetic). Fork-copy
ownership and every derived view match the JSON path.

The legacy JSON decoder used to key its fingerprint index without the
cache-missing bits. Two tuples that differed only in whether a cache counter was
missing or zero then shared one key, so after a JSON restart a new row could
be interned onto the wrong tuple (its missing counters read as zero, or the
reverse). The decoder now uses the same key; the defect is fixed rather than
reproduced, and a regression test covers it.

## Writes

- The engine records changed, removed and replaced occurrences in a persist
  delta. The store takes the delta inside `BEGIN IMMEDIATE` and restores it if
  the transaction rolls back, so a failed write is retried in full by the next
  checkpoint. Everything from the delta take to `COMMIT` is synchronous: rows
  and cursor/coverage fields always describe one in-memory state.
- An incremental write upserts changed rows in place (keeping `ord`),
  deletes removed rows and re-inserts a removed-then-re-added row at the end,
  matching `Map` order. Sessions and projects are upserted only when changed.
- Every write is one of three modes, chosen inside the transaction:
  - **delta**: the `(epoch, revision)` this process last loaded or wrote still
    matches; only the persist delta is applied.
  - **reconcile**: another process wrote since (the fence moved). The store
    walks the stored rows in `ord` order next to the in-memory Map, updates
    rows that differ, deletes stored rows the Map no longer has, and from the
    first row out of Map order deletes the stored tail and appends the rest.
    The result is exactly this process's state and order (last writer wins),
    but only real differences are written. A handle whose dictionary cache was
    dropped by a rolled-back write reloads it first, so a retry does not
    rewrite unchanged rows. The measurements below are for small deltas (40
    rows per write). Two indexes that differ in many rows stage every
    difference and apply them in one transaction, so such a write holds the
    worker and the write lock longer, as a full rewrite does.
  - **full**: the delta is a replacement (a rebuild), or the stored index is
    incomplete or of another version.

  Two processes therefore never interleave their rows. Before reconcile, a
  fenced write rewrote the whole index. With two writers alternating on a
  253K-row index, that was 19 full rewrites in 10 rounds (940 MB written,
  p50 0.8–1.2 s per write); reconcile wrote 0.39 MB in total (p50 about
  0.38 s, dominated by the ordered scan). See "Multi-process measurements".
- Presentation slots are rewritten only when their hash changed. Session DTOs
  are evicted oldest-first to keep the presentation (header plus slots) under
  4 MiB of UTF-8. The JSON sidecar additionally capped itself at the compact
  snapshot size; the SQLite store keeps only the 4 MiB cap. Slot keys never
  contain a NUL: `node:sqlite` returns TEXT cut at the first NUL, so such a key
  could not be found or deleted again.
- `cache_spill` is off on the store connection. Random `message_id` index
  updates overflow SQLite's default page cache in a large write, and every
  spill rewrites pages into the WAL. On a 1M-row synthetic index that turned a
  ~150 MB write into ~2.8 GB. Dirty pages are now held until `COMMIT`, so a
  write's transient memory is bounded by the pages it changes. That is
  comparable to the JSON baseline, which serialized the whole index into one
  string.
- Write scheduling is unchanged: a no-change refresh does not checkpoint the
  index, exactly as before. (The JSON baseline sometimes captured a newer
  frontier because an earlier, slower write was still in flight; that was
  latency, not a contract.)

### WAL size

`journal_size_limit` only truncates the `-wal` file after a checkpoint that
reset it; it does not bound how large the log grows. A long reader (another
process's load) keeps automatic checkpoints from resetting the log, and the
log can grow past the limit during a large write. After each committed write
the store therefore checks the `-wal` size. Only when the size exceeds the same
8 MiB limit does it run `wal_checkpoint(TRUNCATE)`, with the busy timeout set
to 0 for that call. TRUNCATE waits on the busy handler while readers are
active; with the normal 3 s timeout it blocked the worker for about 3 s behind
another process's open read. A checkpoint that cannot complete is skipped, and
a later write retries it. The limit is not a hard bound: the log can exceed
8 MiB while a reader holds it, and shrinks after the reader finishes and the
next write checkpoints. Index and presentation commits both run this check.
In the 3-writer stress run below, the largest log seen
was 1.5 MB (149 MB before reconcile).

## Loads

- One read transaction covers the whole load, so a concurrent writer can never
  mix two revisions into one in-memory index. The warm presentation header and
  its slots are likewise read in one transaction, so a header never certifies
  another process's DTOs.
- The load hands the worker's event loop back after each 50 ms of work. A
  warm cached Home or Project response that arrives meanwhile is served
  instead of waiting for the full scan. (The JSON baseline got a similar
  window from its asynchronous file read before its synchronous parse.) The
  slice is time-based because each event-loop turn has a fixed cost in Bun on
  a large heap. Yielding every 4,096 rows made a 253K-row load about 60%
  slower; 50 ms slices cost about 8%.
- Store operations run one at a time on one connection, in call order. A
  write queued during a load waits for the load's read transaction to end. A
  `close()` during an operation takes effect when that operation returns.

Selective presentation loading (reading only the slot a request needs) is
deferred. The whole presentation is read once per worker start (the measured
real presentation is about 2.7 MB; reading it took about 59 ms against 39 ms
for the JSON sidecar). The engine also writes its complete presentation, so a
partially loaded set would make the next write delete the slots it did not
load. The possible saving is about 50 ms once per worker start, and doing it
safely needs engine changes.

### Cold index build

The first-ever index build is the only path that reads the whole OpenCode
source, and it is what a large "loading" report is measuring. Phase split on a
real 7.6 GB source (Windows, Bun 1.3.14, engine in process, fresh
`analytics.sqlite`):

| Phase | ms |
| --- | ---: |
| `historicalPayloadRead` | 124,676 |
| `revisionDiscovery` | 27,650 |
| `modelUpdate` | 1,274 |
| `metadataRead` | 100 |
| `dtoAggregation` | 94 |
| `presentationLoad` | 14 |
| `indexLoad` | 1 |
| `changedPayloadRead`, `activityModelUpdate`, `persistenceWrite` | 0 |
| wall | 155,462 |
| process CPU | 52,781 |

Reading source payloads is 80% and revision discovery 18%; decoding, index
construction and SQLite persistence together are about 1.4 s. Wall exceeds CPU
by about 102 s, and that wait sits inside the two payload phases rather than in
lock or checkpoint work: `persistenceWrite` is 0 ms cold and 19 ms warm.

The same read under machine contention took 94.7 s and 99.5 s against 15.9 s
quiet, with 42.4 s of host CPU in the 99.5 s run. That is amplified I/O wait, not
CPU starvation: the scan had CPU available and spent its time waiting on reads.
With the index present the read is 5.7 s once after a restart and 0.8 s
thereafter, and a quota chart read stays at 106-185 ms without creating the
worker at all. No scheduling change removes the first-ever scan; the accepted
scoped-activity work only keeps it off the ordinary read path.

## Migration from analytics-v3.json

- On the first load without a SQLite index, a valid `analytics-v3.json` is
  decoded with the existing JSON decoder and written as a whole index with its
  original `savedAt`; a valid sidecar is imported into the presentation slots.
- The direct import reads the committed index back and compares its row count.
  The legacy file, its sidecar and their orphaned temp files are removed only
  once the database holds a committed index: the verified import, a later
  successful load of the SQLite index, or the first checkpoint of a source
  rebuild. The database must also hold a presentation: a valid sidecar not yet imported
  is imported first, whichever of the two loads runs first. A sidecar that
  cannot be read keeps both legacy files for the next start. An unreadable or
  older-version legacy index stays until a SQLite index commits from a source
  rebuild.
- Migration is idempotent and resumable: an interrupted migration leaves the
  legacy files in place and repeats on the next start.
- The JSON writers (`saveAnalyticsSnapshot`, `saveAnalyticsPresentation`) and
  the sidecar budget fitting are removed; nothing writes `analytics-v3.json`
  any more. The decoders, `loadAnalyticsSnapshot`, legacy-file and orphaned
  temp cleanup and the DTO serialization the SQLite slots share are kept for
  migration. Tests create legacy files with
  `tests/helpers/legacy-analytics-files.ts`.

## Recovery, concurrency and versions

- A corrupt database (`SQLITE_CORRUPT`, `SQLITE_NOTADB`) is replaced, never
  repaired: the store removes only `analytics.sqlite` and its `-wal`, `-shm`
  and `-journal` files, then rebuilds from source. Each connection records the
  device and inode of the file it opened. While the connection is open that
  inode cannot be freed, so a matching device and inode proves the path still
  names the file that reported the corruption. Only then does the store take
  the file's full identity (device, inode, birth and change time) and remove
  the database, and only if the identity is still unchanged at removal. A
  database another process has already rebuilt is never deleted: recovery just
  closes its connection and reopens through the guarded open path. The journals
  are removed only after the database file, and only while no database exists
  again. Each existence check is followed at once by its synchronous unlink. If
  the removal fails (another process still has the file open on Windows), its
  journals are left alone.
- A database whose `schema_version` is newer than this build is never written,
  migrated or rebuilt, and its journal mode is not changed; the engine runs
  from source in memory instead, so two installed versions cannot destroy each
  other's cache. The version is checked again inside every read and write
  transaction, so a handle opened before another process upgraded the file
  stops writing to it. A schema replaced by an older layout makes the handle
  reopen (and rebuild) before its next write.
- An older or missing schema is dropped and recreated (derived data only).
- WAL lets readers proceed during a write. Writers serialize on
  `BEGIN IMMEDIATE` with the busy timeout; a write that cannot get the lock
  fails, keeps its delta and is retried by the next checkpoint.
- Under Bun (OpenCode's runtime) every statement is finalized before close.
  Otherwise `bun:sqlite` keeps the connection, and on Windows the file lock,
  alive after `close()`.

## Local trust boundary

`analytics.sqlite` is trusted like `analytics-v3.json` was: it lives in the
user's state directory and only that user can change it.

- The store never opens a database whose file, `-wal`, `-shm` or `-journal` is
  a symlink or a hard link, because SQLite writes through links (the JSON
  writer replaced its file by rename). Links in parent directories are not
  checked, as in the baseline.
- Rows are type-checked and an inconsistent index is rebuilt from source, at
  the same depth as the JSON decoder. A deliberately crafted file can still
  make a load slow or large; that requires write access to the user's state
  directory, as with the JSON file.
- Session titles and project paths are stored exactly as the JSON index and
  sidecar stored them. Outside Windows the database is created `0600` in a
  `0700` directory, like Usage history.
- Recovery is not locked across processes (by design: no distributed lock).
  The identity checks above stop one process from removing another's rebuild
  because of a corruption it saw in an older file. What remains is the
  interval between a synchronous existence check and the `unlink` right after
  it. Outside Windows, another process that creates the database and its WAL
  in exactly that interval can lose the journal it just opened. Windows refuses
  to unlink an open file, so the removal fails instead. The worst case is a
  corrupt or stale derived index, which the next open detects and rebuilds
  from source. Usage history is never involved.

## Returning to the baseline

The baseline build reads only `analytics-v3.json`. After migration that file is
gone, so the baseline rebuilds its index from the OpenCode database on first
start (a full read: minutes on a multi-GB history) and writes a new JSON file.
Nothing else is lost; `analytics.sqlite` is ignored by the baseline and may be
deleted. There is no dual-write.

## Multi-process measurements

`scripts/benchmark-analytics-contention.mjs` runs N writer processes against one
store (Bun, Windows, synthetic 253K-row index, 40 changed rows per write).
Builds: B is the reviewed candidate `94c4b7e6`, C is this design.

| Scenario | Build | Full rewrites | Reconciles | Write p50 | Write p95 | Written | Max WAL |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 writers, alternating, 10 rounds | B | 19 | 0 | 0.8–1.2 s | 0.9–1.3 s | 940 MB | 24 KB |
| 2 writers, alternating, 10 rounds | C | 0 | 19 | ~0.37 s | ~0.45 s | 0.39 MB | 321 KB |
| 3 writers, 15 rounds, ~300 ms apart | B | 42 | 0 | 2.8 s | 5.4 s | not measured | 149 MB |
| 3 writers, 15 rounds, ~300 ms apart | C | 0 | 41 | 0.59 s | 1.9 s | 1.6 MB | 1.5 MB |

A single writer's delta write measured p50 5.5 ms. In the free-running C run
one write timed out on the lock; a failed write keeps its delta and the next
checkpoint retries it (covered by the store tests). The 3 s busy timeout is
unchanged: the slowest write in the 3-writer stress took 2.75 s, and a
timed-out write loses nothing. B's two alternating runs differ (p50 0.82 s
and 1.16 s) because of machine load; both are full rewrites.

## Single-process measurements (three builds)

`scripts/benchmark-analytics-ab.mjs`, Bun 1.3.14, Windows, identical pricing
data, alternating run order. A is the JSON baseline `186452b7`, B the reviewed
candidate `94c4b7e6`, C this design. Real history: 3 runs per build, median.
Other work on the machine disturbed single runs (one run took 6× as long), so
only differences larger than the spread are reported.

| Real history (median ms) | A JSON | B | C |
| --- | ---: | ---: | ---: |
| Cold Home 7d | 601 | 511 | 481–541 |
| Lifetime Home | 15,696 | 13,772 | 11,953–12,041 |
| Project long lifetime | 7,132 | 5,977 | 4,451–4,461 |
| Warm reopen Home 7d | 96 | 72 | 66–70 |
| Warm reopen Project 30d | 7 | 34 | 33–34 |
| Footprint after deltas | 51.8 MB | 42.6 MB | 42.6 MB |
| Worker peak heap | 845 MiB | 816 MiB | 816–817 MiB |
| Worker peak RSS | 2,047 MiB | 2,095 MiB | 2,092–2,094 MiB |

C ranges cover its two series (against A and against B). The warm Project
reopen is about 26 ms slower than JSON (already in B, unchanged in C); the
owner accepted it, and it was not optimized further. No-change refresh times overlap between
builds (spread larger than the difference).

Synthetic profiles (2 runs per build, min–max) give the write volume of one
incremental refresh, measured as OS-reported bytes written:

| Profile, add 100 rows | A JSON | C |
| --- | ---: | ---: |
| dense-30d | 45–68 MB | 0.5–4.3 MB |
| long-lifetime | 19.9 MB | 2.5 MB |
| heavy-history | 93.6 MB | 0.5 MB |
| deep-session-tree | 2.7–4.0 MB | 3.3 MB |

The JSON writer rewrites the whole index on every checkpoint; SQLite writes
the changed rows and pages. On the smallest profile the two are equal, and
SQLite's page granularity makes the store larger than the JSON file (4.3 MB
against 1.9 MB). B and C write comparable bytes in a single process; C's changes
only affect multi-process writes. Synthetic peak RSS is 18–25% higher for
SQLite than JSON on three of four profiles, while peak heap is lower; RSS
counts SQLite's native page cache and the dirty pages a large write holds
until `COMMIT` (`cache_spill` off). That attribution is not separately
measured.

Two benchmark checks fail in every build and are not regressions:
`workerRetainedBounded`, and an occasional off-by-one step count in the
relative 7-day window (a step leaves the window while the run is in
progress). The JSON baseline additionally misses the 1,000-row and two-day
insertions on its first refresh and counts them one refresh later. The engine
is identical apart from persistence, so its timings for those two scenarios
measure a refresh that did not ingest the rows. They are excluded from the
comparison.

## Activity reads without full hydration

The Usage activity read (`activity()`) used to hydrate the full Analytics
model: every positive occurrence of the whole history was applied before any
interval was answered. It now uses the full model only when that model is
already hydrated and current. Otherwise it builds a scoped model from the
compact index that holds only the rows completed at or after the query's
first interval, aligned down to the model's hour bucket.

- Ownership stays exact. Fork copies share one fingerprint, and the
  fingerprint includes the completion time, so a completion-time bound
  includes or excludes a whole ownership group. Owner selection depends only
  on the group, not on session metadata.
- Sums stay exact. The bound is an hour-bucket start, so every bucket holds
  all of its rows in index order, as in a full hydration. Floating-point cost
  totals are therefore added in the same order.
- A wider read extends the scoped model with the older rows only.
- Incremental refreshes apply the same upserts and removals to it, filtered
  by its bound. This covers new, revised and removed rows, effort changes and
  completion times that move across the bound.
- It is dropped on full hydration (the full model then answers), on a pricing
  revision, on source replacement and on close. A pricing revision also
  clears the stale full model, so the two are never resident together with
  old rates.
- Coverage is unchanged: it is still certified only by the loaded index's
  trusted extent. After a restart the presentation is newer than the index,
  so coverage stays uncertified until a global refresh. The first activity
  read starts that refresh at once, as Home does. If it fails or is still
  running, later reads follow the normal refresh interval.

No processed activity is persisted. Building a 30-day scoped model on the
real history costs about 0.36 s, while loading the index costs about 0.8 s.
Persisted aggregates would need invalidation for pricing, ownership, forks and
source replacement for that saving. An index on `completed_at` makes a 1-day
SQL range scan 7 ms instead of 92 ms and a 30-day scan 155 ms instead of
233 ms, for 1.15 MB (2.7%). But the background refresh loads the whole index
anyway, so it is deferred.

Home and Project also sum every project, or every root tree, in one pass
over the window's steps, instead of one pass per project or tree. Output is
byte-identical on the real history: Home and all 19 projects, 7-day and
Lifetime. Model-side aggregation for the largest Project Lifetime dropped
from about 4,000 ms to 50 ms, and for Home Lifetime from 415 ms to 52 ms.

### Measurements (A JSON, B accepted SQLite, C this round)

Fresh worker on a warm state (index plus presentation), restarted after a
close. Real history with 273K occurrences and identical pricing, using Bun
1.3.14 on Windows. Three alternating rounds; median [min–max]. A is
`186452b7`, B `44161fdd` (code identical to `3f91235d`), C `c535400c`. The
review fixes in `9862ccbb` change the scoped bound by under one hour.

| First activity read | A | B | C |
| --- | ---: | ---: | ---: |
| 1 day, hourly | 3,157 [3,113–3,223] | 2,431 [2,351–2,617] | 1,117 [1,067–1,164] |
| 7 days, 5 h | 3,106 [3,101–3,249] | 2,519 [2,492–2,541] | 1,154 [1,106–3,446] |
| 30 days, 5 h | 3,194 [3,135–7,429] | 2,552 [2,368–4,331] | 1,437 [1,351–1,913] |
| 3 days spread over 30 | 3,198 [3,149–5,131] | 2,681 [2,415–2,885] | 1,473 [1,385–1,792] |
| 365 days, daily | 3,275 [3,140–3,379] | 2,540 [2,436–2,564] | 2,613 [2,399–3,215] |

All times are in ms. Step counts are identical between builds within a round;
the window moves while a round runs. Repeat reads are equal in all builds
(3–40 ms). The C outlier (3,446 ms) is one run whose index load took 2.4 s on
a busy machine.

| Same reads: model work / peak RSS / RSS after GC | A | B | C |
| --- | --- | --- | --- |
| 1 day | 2.3 s / 1,895 / 1,562 MB | 1.39 s / 1,343 / 1,073 MB | 18 ms / 488 / 480 MB |
| 7 days | 2.3 s / 1,900 / 1,585 MB | 1.46 s / 1,344 / 1,068 MB | 118 ms / 575 / 523 MB |
| 30 days | 2.3 s / 1,900 / 1,556 MB | 1.39 s / 1,345 / 1,071 MB | 360 ms / 722 / 597 MB |
| 365 days | 2.3 s / 1,909 / 1,583 MB | 1.42 s / 1,378 / 1,075 MB | 1.51 s / 1,393 / 957 MB |

Model work is full hydration in A and B, and the scoped build in C. Index
load is about 0.65 s in A and 0.8 s in B and C, and is now the larger part
of a short read in C. A year-long read holds most of the history, so it
costs about what B does.

| Home and Project (ms) | A | B | C |
| --- | ---: | ---: | ---: |
| Warm Home 7d | 23 | 41 | 38 |
| Warm Home 30d | 22 | 39 | 39 |
| Warm Home Lifetime | 24 | 42 | 50 [39–51] |
| Largest Project Lifetime, first | 18,907 | 18,271 | 15,663 |
| Largest Project Lifetime, repeat | 15,854 | 15,174 | 12,261 |
| Largest Project 7d, first | 15,198 | 13,309 | 13,128 |

The warm Home reopen is the accepted presentation-load difference against
JSON. The Lifetime Home medians of B and C overlap in their ranges, and C
does not change that path. The largest project has 506 root sessions.
Opened right after a restart, before any global refresh, it costs an exact
scoped reconciliation: about 10 s of source payload reading per call, plus
1.5–1.8 s of persistence. That cost is the same in all three builds, and the
one-pass sums remove about 3 s of it. In normal use a global refresh covers
the window first, and a scoped project read then reads no payload.

A second series ran on the same states with C at `9862ccbb`: three
alternating rounds, nothing else benchmarking at the same time.

| After restart (ms) | A | B | C |
| --- | ---: | ---: | ---: |
| 7-day activity until coverage is certified | 7,344 [5,919–10,749] | 4,712 [4,383–7,056] | 2,970 [2,471–3,187] |
| 7-day activity read during a large Project Lifetime read | 5,305 [3,262–5,364] | 3,125 [2,867–3,949] | 1,270 [1,264–2,738] |
| That Project Lifetime read | 13,171 | 9,939 | 4,271 |
| Peak RSS of the concurrent pair (MB) | 2,408 | 1,933 | 1,522 |

The time to certified coverage includes the forced global refresh. Peak RSS
while polling for certification is 2,156 MB in A, 1,457 MB in B and 582 MB in
C. In the concurrent pair, the activity read answers from the scoped model
while the project read hydrates the full model. The project read itself needs
no payload read here, because the refresh started by the activity read covers
its window first. Its gain comes from the one-pass sums.

The footprint is unchanged (no schema change; 42.8 MB on this history).

## Integrated Usage reads (release candidate)

The Usage view has two reads with different speed classes, so they are measured
separately: the quota chart (`usage()`) and the recorded-activity enrichment
(`usageActivity()`). This round ran them through the production
`createDashboardReadSource` wiring against the owner's real OpenCode database
(7.6 GB) and a copy of the owner's `usage-history.sqlite` (2.3 MB, 5 account
cards), on Windows with Node 22.23.2. Analytics state was redirected to a temp
directory, so the owner's own files were only read for the copy.

| Read | Cold, first in the process | Warm | Analytics worker created |
| --- | ---: | ---: | ---: |
| Quota chart, 7 days | 47 ms | 42 ms | 0 |
| Quota chart, 7 days, both import harnesses enabled | 36 ms | — | 0 |
| Quota chart, 7 days, after a restart with a persisted snapshot | 42–49 ms | 32–37 ms | 0 |

| Recorded-activity enrichment, 7 days | Time | Host peak RSS |
| --- | ---: | ---: |
| First read after a restart (persisted snapshot, ~0.8 s index load) | 2.11–2.18 s | 269 MB |
| Repeat read | 203–267 ms | 303 MB |
| First read ever (no snapshot: full source scan of 7.6 GB) | 14.2 s | 290 MB |

The enrichment reported `recorded`, `unavailable` and `not-recorded` per
account, which is the documented set of states, and the chart read succeeded
before, between and after those reads without ever creating the worker.

An unrelated heavy Analytics read (Home Lifetime over 67 projects) took 20.6 s
and peaked at 1.39 GB; the chart read measured 32–49 ms around it. Layers
matter when comparing with the A/B/C round above: those figures measure the
engine's own activity read (about 1.15 s for 7 days and 575 MB once the worker
holds the model) and the snapshot builder on an already-open store (6–17 ms),
while these measure the whole host read including the worker transport, the
snapshot load and the store open. They are not a regression of either layer.

Not measured in this round: the concurrent contention case (enrichment during a
heavy Project Lifetime read) and the warm-reopen Home read. The local harness
could not complete them — the worker transport left its promise unsettled when a
snapshot written by an earlier aborted run was reused — so the accepted figures
from the A/B/C round remain the reference for those two: activity during a large
Project Lifetime read 1.27 s with the project read itself at 4.27 s.

## Deferred

- Executing Home, Project and group queries in SQL, or over a scoped model,
  instead of the full in-memory model. Activity no longer needs the full model
  (see above). Finite Home and Project windows could use a bounded model in the
  same way, but cached presentation entries, rederivation and the
  `unpricedRoutes` view all assume one full model, so it is not done here.
- An index on `completed_at` and a SQL range read for activity before the index
  loads (see "Activity reads without full hydration").
- A scoped project read right after a restart reconciles the project's window
  from source payloads (about 10 s for a 506-root-session project). Using the
  global delta frontier for it would change the exact-reconcile contract.
- Selective presentation loading (see "Loads").
- A reconcile scan that avoids reading every stored row's `ord` and `id` when
  only a few rows differ; today it costs about 65 ms of the reconcile on 253K
  rows.

## Provider quota disk cache (not migrated)

Per-provider JSON files under `<cache>/opencode-quota-gui/quota-provider-state/`
hold the last normalized provider result per cache key (a SHA-256 of the
logical key, never credentials), replayed within the TTL and kept as
last-good. They stay as files:

- They are small and few (one file of 731 B on the measured machine). At that
  size, an atomic write measured p50 1.2 ms (Bun) / 1.4 ms (Node) and a read
  plus parse 0.4 / 0.7 ms (200 iterations, Windows). That is at most one of
  each per provider poll, so a shared database has nothing material to save.
  (An 8 KB entry read measured ~14 ms p50 under Bun's async `readFile` and
  0.8 ms under Node; it is a runtime cost, not one a database would remove.)
- They live in the disposable cache directory on purpose. Moving them into
  `usage-history.sqlite` would couple a disposable cache to the one
  irreplaceable store: a cache-schema change or cache corruption recovery
  would then touch Usage history. Moving them into `analytics.sqlite` would put
  them in the state directory and under its drop-and-rebuild schema policy.
- A cached read never creates a measured quota observation, and no provider
  request, credential or token is added by this change.

## Cache Observer compatibility (v1.5.0)

The Cache Observer is in memory today (at most 128 invocations per scope) and
reconstructs history from OpenCode `message.list`. Every field it needs is
derivable from the OpenCode database: dispatch (`time.created`), completion,
route (provider, model, variant) and cache counts. That makes observer history
derived data, which fits `analytics.sqlite` and its rebuild policy. Two gaps
must be closed first:

- The occurrence table has no finish reason, and the observer only counts
  successful primary calls (`stop`, `tool-calls`). Add a column; it is a schema
  version bump, which rebuilds the index from source once.
- Per-session replay needs an index on `(session_ref, completed_at)`. It can
  be created additively (`CREATE INDEX IF NOT EXISTS`) without a rebuild.

Observer state that cannot be derived (for example live-only timing that
OpenCode does not persist) must not go into `analytics.sqlite`, because a
schema change there drops every table. It would need an additive-migration
store like Usage history.
