# Changelog

User-facing release notes for OpenCode Quota GUI.

## 1.5.2

### Added

- **Optional grey usage colours.** Two independent settings at the top of Settings, under **Usage colors**, replace the green, amber and red usage colours with stepped greys where brighter means more used. **Grey session header rings and preview** (`greySessionHeaderUsage`) changes the session header rings and hover preview; **Grey dashboard quota bars** (`greyDashboardUsage`) changes the dashboard quota bars, chart badges and saved-reset counts. Both are off by default. Peak pricing colours and status messages, icons and errors stay as they are.

### Fixed

- **Last-known quota on Windows.** While OpenCode runs, Windows keeps each provider's last-known quota through failed checks, and key-only providers can auto-resume there. The identity behind this is held in memory only and is never written to disk, so a restart starts fresh.
- **Replacing a login shows the new account's quota.** With several logins for one provider, the cache is keyed by every displayed login instead of one, so replacing a login no longer shows the previous account's quota. This covers Copilot, OpenAI, xAI, OpenCode Go, Mistral Vibe, Kimi Code, Kimi Code (CN), MiniMax Token Plan, MiniMax Token Plan (CN), Z.ai, Zhipu, Gemini CLI and Google AGY. OpenAI now uses the credential rather than the workspace id, which its members share. Saved quota for these providers is fetched again once after updating.
- **OpenCode Zen with no member budget.** A 404 from the member budget route is treated as no member budget instead of an error, so a personal organization no longer shows an error or notification for it. Other failures and other routes are unchanged.

## 1.5.1

### Added

- **Even-use pace mark.** Quota bars in the panel and the session header preview show a white line where even use would be in the current window: a used bar places it at the share of the window already elapsed, a remaining bar at its complement. Fixed windows use their known length, a monthly window starts one calendar month before its reset, and provider-reported windows use their own start and end when valid. Session rings do not show the mark.

### Improved

- **Retry really refreshes.** Retry reconnects the panel, then reads settings and quotas again from the providers. It shows that it is working and then says what was refreshed, or what could not be. The panel header has a Refresh button that does the same. On analytics pages both also sync your usage history now, stay busy until the page shows the result, and say so if analytics could not be refreshed. A very long sync is reported as still updating.
- **Older analytics are no longer a warning.** While the panel is catching up it says "Updating analytics…" and clears this by itself. "Data may be stale" with Retry appears only when something did not work.
- **The panel recovers by itself.** When OpenCode reloads its plugins, the panel waits until the plugin answers again and then refreshes.
- **New logins show up sooner.** Adding or changing a provider login refreshes the quota cards while the dashboard is open.

### Fixed

- **Last-known quota survives failed checks.** A transient failure — a rate limit, timeout, network or response error, or a cooldown skip — keeps the card's last readings, reset times and plan name until the next successful check, for every provider including Claude Agent. A rejected credential clears that login's data instead. Expired reset credits still drop when their reset time passes.
- **Save no longer waits without an answer.** It shows "Saving…", and if a save fails, the reason stays next to the button and your changes are kept.
- **"Display settings may be stale" clears** as soon as current settings have been read.
- **OpenCode Go with an API key.** The card is no longer missing when a Console login without a Go subscription is also present, and a new subscription is noticed without a restart.

## 1.5.0

### Improved

- **The panel draws 1.4.0's dashboard as an embedded page.** Quota, Usage, Analytics and Inference (called Models in 1.4.0) are the same views and the same cards as 1.4.0, drawn in OpenCode Desktop's own web surface inside the side panel. There is no separate native chart dashboard.
- **Settings in a dialog.** OpenCode Settings → **Quota & Analytics** has one row with an **Open settings** button, which opens the full settings view in a dialog. The gear in the panel opens the same view.
- **Session header.** Round tokens with up to three rings and the provider's logo replace the percentage figures. Hovering a token shows the preview card.
- **A narrow window says so.** A window too narrow for the panel shows a short notice with a button that opens the dashboard in a dialog.
- **Usage shows what it has while it loads.** A card keeps its recorded numbers on screen with a spinner until the rest is read. If a source cannot be read, the card names it.
- **Every chart marker explains itself.** Hover a reset or any other marker to see what happened and when. A reading and all events at the same spot share one tooltip, and the keyboard reaches them too.
- **Usage breakdown by quota.** In **Current**, a card lists models, tokens and cost for each quota window. In the longer ranges, quotas that share one allowance show one list, and separate ones, such as Vibe and Studio, each get their own.
- **Usage shows only the windows you still have.** In **Current**, a quota window the provider no longer reports is hidden, and it returns as soon as a reading reports it again. The longer ranges keep the full history.
- **The Models tab is now Inference.** The name is the only change: the same ranking, the same Provider/Model switch and the same detail pages, at the same address.
- **Reopening is faster.** The Analytics index stays in memory for five minutes after its last use.
- **Auto-resume providers as logos.** Settings shows the supported providers as a row of logos with the name on hover.
- **More provider logos.** The bundled models.dev logos are updated, including SubQ.

### Fixed

- **Models, tokens and cost for Claude Agent.** The Usage breakdown no longer disappears when the newest activity is not indexed yet.
- **False markers in Usage.** A reading without a plan name is no longer drawn as a plan change, and a scheduled reset followed by a higher allowance is drawn as a reset.
- **The current 5-hour chart covers five hours.** After idle time it no longer starts at the previous reset.
- **Usage cards follow your card order.** A saved order applies at once, also before the first quota check.
- **One Mistral card after a restart.** Keys proven to share one billing organization stay on one card when a later check fails or has not run yet. Only opaque card ids are stored for this.
- **Mistral Vibe pricing.** Vibe activity in OpenCode is priced at Mistral's API rates.

### Compatibility

- **OpenCode Desktop 2.6.4 or newer.** The Psychoscript GUI needs OpenCode Desktop 2.6.4+ (plugin contract 1.22), and the `@opencode/plugin` peer range stays `>=2.6.4 <3`. Users on older Desktops stay on `opencode-quota-gui@1.4.0`.
- **No data migration.** The settings file, the usage history and the Analytics store are read as they are; nothing is converted or moved.
- **The browser dashboard stays.** The removal announced in 1.4.0 is withdrawn. It works as in 1.4.0, off by default, as a fallback if the panel gives you trouble: set `dashboard.enabled` to `true` and restart OpenCode.
- **Enable the plugin once after updating.** OpenCode asks once to enable the plugin again after an update.

## 1.4.0

### Added

- **Usage view.** A new tab beside Quota, in the Native panel and in the browser dashboard: one card per account, and one chart per quota window, stacked. Ranges are **Current**, **24h**, **7d**, **30d** and **Lifetime**, and each chart follows the Remaining/Used setting.
- **Local quota history.** The readings the plugin already polls are now stored in a private `usage-history.sqlite` (WAL journal) under the state directory. It adds no provider requests and uploads nothing. Budget rows are recorded only when the provider reports a scheduled reset.
- **Recorded activity beside the quota.** Each card and each inspected interval shows recorded tokens and an API-equivalent cost, from a read that starts after the charts. Which tokens caused which quota change stays deferred to v1.5.0.
- **Opt-in Claude Code and Codex import** (both off by default). Only timestamps, models, effort and token counts are imported, identifiers are hashed, and each harness can be deleted on its own from Settings. Imported Codex history lands inside the OpenAI card.
- **Mistral Vibe and the official Antigravity CLI** as quota providers, with golden row-id, visibility and notification tests. The session header rings both: Antigravity rings every window it reports up to three, and only its two five-hour windows when it reports four or more.

### Improved

- **Analytics on SQLite.** The Analytics index and the warm presentation cache now live in `analytics.sqlite`. Two hosts writing at once reconcile the differences between their indexes instead of rewriting the whole index: on a 253K-row index, ten alternating rounds wrote 0.39 MB, against 940 MB of full rewrites on the old path.
- **Charts you can read at a glance.** One continuous line with a dot at each measured reading, a crosshair that follows the pointer, and time steps that fit the window: a long window steps by the card's own five-hour sessions, a long history by weeks and months, and each step is marked instead of every reading.
- **Tooltips that price what they list.** Each model line in the interval tooltip carries its API-equivalent cost, and a cache-read fallback price is marked as an upper bound rather than a settled rate. Quota row amounts moved into the value badge tooltip.
- **One Mistral card per billing organization.** Every saved login is read, and keys of one organization share a card through a presentation-only link while card ids, rows and history stay separate. Rows are named **Vibe** and **Studio**, and Settings keeps two keys of one organization distinguishable.
- **OpenCode Go runway forecast.** OpenCode Go quotas now show the runway forecast: the five-hour and weekly windows from their fixed lengths, and the monthly window only when the Console reports when it started.
- **Diagnostics you can paste.** Copied diagnostics include the server build, the runtime, usage store facts and import facts. A refused Claude Agent usage request now names its category: a confirmed 429 with the retry time when known, a cooldown skip, a timeout, an unreadable response, a server error, another status, or no response. Only a numeric status is kept, and no response body reaches those fields.

### Fixed

- **One turn counted once.** A turn is no longer counted twice, a model no longer appears twice in the interval tooltip, and imported Claude Code activity never duplicates turns OpenCode already recorded.
- **Pricing.** Codex reasoning effort is billed once, a one-hour cache write at twice the input rate, and every usage row is priced through one helper and one accumulator instead of per-surface copies.
- **Deleted imported history stays deleted.** The deletion is fenced on every path: the foreground action, background derivation, the failure fallback and both clients.
- **A provider card survives a failed read.** A measured card keeps its numbers through transient failures, a rejected credential drops that login's measurements, and a login change drops reads still running for the old login.
- **Range controls.** The selected label is centred on the segment that carries it, and the control's fit follows the type scale instead of fixed breakpoints.
- **OpenAI windows.** A 2592000-second window reads as monthly.

### Compatibility

- **Analytics migrates itself.** On the first start without a SQLite index, a valid `analytics-v3.json` and its sidecar are imported, then removed once the database holds a committed index and a presentation. Migration is idempotent and resumable, and the presentation cache moves to version 9.
- **Usage history is the irreplaceable store.** `usage-history.sqlite` holds the recorded quota readings, so deleting it loses them. The Analytics store never opens, rebuilds or removes it.
- **Imports stay off until you enable them.** Both switches live in Settings, and each harness's imported history can be deleted with a confirmation.
- **The browser dashboard is deprecated.** It is removed in v1.5.0; v1.4.0 is the last release that ships it.
- **OpenCode support unchanged.** The `@opencode/plugin` peer range remains `>=2.0.16 <2.5.0`; the full Native integration requires OpenCode Desktop 2.2.1 or newer, with Node.js 22.13+ or 23.4+.

## 1.3.3

### Improved

- **Compact cache TTL.** The Native composer pill shows the estimated cache TTL as `M:SS` below one hour and `H:MM:SS` from one hour up, for example `TTL ~4:30`, while screen-reader text keeps the full duration. An elapsed estimate now reads `Expired ~0:15 ago` instead of a negative countdown.
- **Dynamic Claude Agent alias pricing.** Unversioned `claude-agent` aliases `opus`, `sonnet`, `haiku` and `fable` resolve to an Anthropic pricing target through a unique models.dev display-name match. Current native evidence wins, then the last confirmed target, then the established static alias when one exists. Ambiguous evidence never guesses, and a current target the catalog cannot price stays **Unpriced** rather than inheriting an older rate.
- **Alias pricing in model tooltips.** The model tooltip shows the resolved pricing target, whether it came from the last observed native alias name with a current models.dev catalog match, the last observed target without catalog corroboration, a static fallback, or no confirmed target. It also states whether an API-equivalent estimate is available and that historical usage recorded under an alias does not identify an exact historical model version.
- **Project composition in Analytics.** Hovering or focusing a project row previews that project's proportional token contribution inside each chart bucket and emphasizes its share without changing totals or bar geometry; hovering or focusing the chart highlights the matching project row. The chart summary adds the project's token share and, when both the project and the range total are fully priced, its API-equivalent cost share. Partial or unpriced data never produces a fabricated cost share (#5).

### Fixed

- **Completed subagent cache metrics.** A completed child can make cache history readable after an empty or fenced first read. The pill now retries only the still-missing session behind the active read, without aborting sibling pagination or re-enqueueing itself, so completed subagents gain cache metrics when their history becomes available.
- **Warming cannot extend another model's TTL.** `session.cache.warming` now carries provider, model and optional variant, and it anchors an estimate only when the latest retained invocation has the same route. A warming request for one model can no longer extend another model's estimated cache retention; route-less events from older producers no longer anchor.
- **Alias prices recover after a catalog refresh.** A previously unresolved Claude Agent alias keeps its observed native display name and is re-matched against the current models.dev catalog. When a later refresh adds the model, the alias becomes priced without another Claude Agent request or an OpenCode restart. Zero matches stay **Unpriced**, and ambiguity no longer lets a newer model inherit an older generation's static price.

### Compatibility

- **Analytics rebuild after upgrading.** The analytics presentation cache moves from version 7 to 8 so saved cards are rebuilt with project composition buckets and alias pricing provenance. The analytics index remains version 4, so an existing index is reused and no full reindex is forced.
- **OpenCode support unchanged.** The `@opencode/plugin` peer range remains `>=2.0.16 <2.5.0`; the full Native integration requires OpenCode Desktop 2.2.1 or newer, with Node.js 22.13+ or 23.4+.

## 1.3.2

### Added

- **Analytics opens warm.** Saved analytics appears at once while a refresh runs. With no saved data, a fast provisional 7-day view is shown as updating and is replaced by the exact one. Opening Analytics also prefetches the 30-day and lifetime ranges in the background; their range buttons show a pending ring until they are ready. Lifetime is read first, so its single scan covers the narrower ranges.
- **Session chart series.** The Session chart plots **Context · Main session**, **Cumulative · Main session**, **Cumulative · Session tree** and **Cache Rate · Main session** together. The Session Tree table is redesigned as Name | Agent | Model | Cache Rate | Tokens, with each session's own values. Model and effort changes are marked on the chart (#17, #19).
- **Input markers.** Steps that answer a message are marked **User prompt** on root sessions and **Orchestrator message** on subsessions. Only the position is stored, never the prompt text.
- **Provider logos in model labels.** The Composer Pill, Session chart tooltip, Session Tree and session header show the provider's logo instead of the `provider/` prefix. Providers without a logo keep the text, and the full `provider/model#variant` stays in the hover text and accessible name.
- **Session model header.** An individual session's header lists the models it used (`a → b`), with a `+N` bubble when they don't fit.
- **Row reorder in Visibility.** Rows inside a quota card can be reordered in Settings by drag or Alt+↑/↓, and the cards render that order.
- **Auto-resume after a quota reset.** The opt-in `autoResumeOnQuotaRecovery` setting sends one `continue` two minutes after the failed route's quota is confirmed reset for the same account, model and window. A positive percentage alone is not proof, and a temporary failed check, cooldown or RPC timeout keeps the continuation pending instead of cancelling it. A route whose provider registration cannot supply route-bound evidence is rejected before the live quota probe and is not polled. Known Claude Agent untyped subscription-limit messages are recognized only when the same Claude identity independently reports the applicable window exhausted. It runs in-process with no daemon, at most once per user-started run, and only for providers that can tie the reset to the failed route. Settings lists the supported providers; the full matrix is in the configuration docs.
- **Claude Agent polling interval.** A new **Claude Agent polling interval** setting (`claudeAgentPollIntervalMs`, default 180 s, minimum 60 s) sets the minimum spacing between Claude usage requests, shared by every OpenCode process on the machine.
- **Per-step timing and idle gaps.** The Session chart shows each message's created-to-completed time and the idle time since the previous message. It also summarizes the **Longest idle gap** and the **Longest high-reuse gap** (cache reuse of 90% or more). These come from stored message times and are observations, not provider cache TTLs (#28).
- **Anthropic API rate limits.** The Anthropic card shows per-minute rate limits observed on your own API-key requests. It is not subscription quota, spend, or balance (#31).
- **Recorded-cost fallback.** When models.dev cannot price a route, Analytics uses the positive cost OpenCode recorded on the message. The estimate tooltip says when this fallback contributed. Zero or missing recorded cost stays **Unpriced** and is never treated as **Free**; models.dev pricing always wins when available.

### Improved

- **Claude usage rate limits.** On a 429, the server's `Retry-After` is honored in full; a missing, zero or invalid value (or one over 24 hours) falls back to 60 → 120 → 240 → 300 s. One request is sent per allowed slot, and the wait survives clock changes and other processes. While waiting, the card keeps its last numbers with a muted **Updated Xm ago · retrying in Ym** line; it turns red only when the credential is rejected or no earlier data exists. On Windows the shared state file holds timing only, never a token or identity.
- **models.dev pricing refresh.** Pricing refreshes at least once every 24 hours, plus an extra refresh when a model is unpriced, with a persisted cap of 10 automatic requests per rolling 24 hours. **Free**, **Priced** and **Unpriced** stay distinct; a `-free` model suffix is never treated as proof of zero cost.
- **Cache values.** Every cache percentage shows two decimals, and unknown cache data is never shown as `0.00%`.
- **Session tooltip.** The header reads `Step N` and, when a chart used more than one model, the step's model plus any model or effort change on the right. Times show without a date unless a step crosses midnight, and colored series are grouped at the top.
- **Analytics reads less.** A refresh is skipped when the database and its WAL are unchanged, retained Analytics payloads are capped, and a failed request is retried automatically once, then on **Retry**.
- **Analytics uses less idle memory.** Quota-only use never starts the analytics worker, and the worker shuts down when idle, releasing its memory.
- **Cache Rate in the Session plot.** Cache Rate is drawn inside the token plot on a fixed 0–100% scale. Unknown cache data appears as a gap or **Unavailable**, never as 0% (#28).
- **Cache pill warming.** The cache pill shows ` · Warming` when OpenCode's warming refresh has refreshed the cache. The state is inferred, and the pill appears only while idle.
- **Quota retry follows the active account.** With `waitForQuotaReset` on, a provider limit is retried once the active account's exhausted quota windows reset. The retry waits for the latest of those resets, plus a one-minute buffer, capped at five hours. Other accounts are not considered; if the active account cannot be identified, OpenCode's own retry decision is kept.

### Fixed

- **Accurate Analytics errors.** Native errors no longer tell you to start a local dashboard server, and a host RPC timeout has its own message. Simultaneous first Analytics requests no longer count one failure twice (#34).
- **Analytics survives host timeouts.** When the host times out an Analytics request, the view re-joins the same read until the worker's time budget ends. Leaving the view or starting a newer request stops it. The loading indicator shows elapsed seconds.
- **Expired Claude token.** When Claude usage returns 401 because the stored access token has expired, the card says so and asks you to run any `claude` command to refresh it, then Retry.
- **Claude usage rejections.** A rejected usage request is no longer reported as a sign-in failure, and Claude card errors can be copied (#33).
- **One Visibility toggle per field.** OpenAI no longer shows duplicate rows, and a field keeps one stable toggle when a provider changes how it reports it, so saved hide and order choices keep applying.
- **Composer Pill hover no longer blinks.** The pill has its own hover card instead of a native tooltip that was rewritten every tick.
- **Claude Agent no longer sticks on "Invalid normalized provider result".** Cooldown, transient and rejected usage results were discarded by result validation, so the card lost its last-good numbers and stayed in a provider-level error. They are now kept, with the muted **retrying in** line during cooldown. A genuinely invalid provider result now records which part failed, without values.
- **Muted Claude errors on the Web dashboard.** The browser dashboard keeps each card's stale flag and error outcome, so retained cooldown or transient errors are muted there too.
- **Persistent provider-error alerts.** A cooldown skip between two real failures no longer resets the failure count.
- **Visibility drag follows the pointer.** A dragged provider card or field stays at the grab point in the Native Desktop host and while the list scrolls, instead of rendering below the cursor. Field rows are indented under their provider header.
- **Older hidden rows stay put.** Reordering rows no longer moves a hide saved by an earlier version to a different row, on Home, in notifications or in the Settings eye.
- **Analytics freshness after reconnect.** Saved Analytics still paints at once but is marked current only after a fresh read lands.
- **Session tree reopens warm.** Opening one session no longer evicts the saved parent or child session views when the database is unchanged; revisiting a large session tree is back to tens of milliseconds.
- **Temporal pricing.** OpenRouter's MiniMax M3.1 Flash schedule no longer shows **Unknown**: absolute Peak/Off-peak rules are compared with their own base price, not the live API price. OpenRouter no longer publishes time-based pricing for DeepSeek V4 Pro 0813 or V4.1 Flash 1017, so those schedules were removed. An **Unknown** interval spans the 3-day preview horizon; it is not an expiry date.
- **Stale Anthropic rate limits.** Once a rate-limit reset time has passed, the card shows only the limit, not the remaining count observed before the reset. An expired retry-after is no longer shown.

### Compatibility

- **OpenCode 2.3.x and 2.4.x supported.** The `@opencode/plugin` peer range is now `>=2.0.16 <2.5.0`; the plugin typechecks and passes its plugin tests against 2.4.1.
- **Analytics rebuild after upgrading.** The analytics snapshot version moved from 3 to 4, so saved analytics is rebuilt once on first use. The presentation version moved from 4 to 7 so saved cards are rebuilt with recorded-cost provenance, the new chart series and input markers.
- **Claude Agent subscription limits in Auto-resume.** OpenCode 2.4.1 can report Claude Agent five-hour or weekly subscription limits as an untyped `provider.unknown` error with only a message. Auto-resume recognizes the known Claude Agent message shapes and, only after the same Claude identity independently reports the applicable window exhausted with a future reset, resumes after it resets. Native retry still acts only on typed provider rate-limit or quota errors and HTTP 429 responses, so it keeps OpenCode's own timing for these untyped messages. Upstream: [anomalyco/opencode#63189](https://github.com/anomalyco/opencode/issues/63189).

## 1.3.1

### Added

- **Cache observation.** The Native composer pill shows the most recent reported primary cache-read percentage and independent session observations. Retention colors are estimates based on documented assumptions, not guarantees of a future cache hit; unsupported routes remain unverified.
- **Quota alert controls.** Configure Native alerts for low quota, exhaustion, reset windows, and provider failures independently, with a master switch and shared cooldown.
- **China 2027 holidays.** Temporal pricing includes the seven official national holiday intervals without changing weekday or weekend rules.

### Improved

- **Session cache details.** A scrollable composer popover displays session activity and available agent, provider, model, and effort information. A model-selection mismatch warns before the next request without claiming that a prior cache was destroyed.
- **Runway on demand.** Eligible quota values and bars show a projected exhaustion tooltip without adding a persistent card row.
- **Provider compatibility.** Alibaba Coding Plan quota uses the official Bailian CLI.
- **Separate Anthropic and Claude Agent providers.** Anthropic is API-only and does not report subscription quota or invent API quota. Claude Agent reports the installed Claude CLI's subscription quota independently, including when its token matches an OpenCode Anthropic OAuth login.
- **Claude Agent quota polling.** The subscription usage request now identifies as the Claude CLI, using the CodexBar-style `claude-cli/<version> (external, cli)` identity; if Anthropic rejects that enhanced request, one bounded retry falls back to the plain `claude-code/<version>` identity. Without a recognized identity Anthropic's usage endpoint answered every poll with HTTP 429, so the card always showed "Claude quota request failed." A rate-limited poll now carries its retry time, so the last good quota stays visible instead of being replaced by an error.
- **Claude Agent saved resets.** When the usage response reports eligible, active, unpaused saved resets, the Claude Agent card shows a read-only `Resets: N available` row with each reset's expiry when known (earliest first). Display is capped at 100 segments, so a larger inventory is truncated rather than hidden. Reset redemption is not supported; resets are never used or spent. A failed refresh clears saved resets, and an expired one is dropped from cached views.
- **Clearer cache pill.** The TTL countdown is marked `~` because it is an estimate from documented assumptions, while the cache share is the measured cache-read share of the last completed call with reliable usage data. The share is labelled `Low reuse` (up to 50%), `Partial reuse` (above 50% to under 90%) or `Hit` (90% or more); a zero stays `Unknown` because OpenCode reports missing cache-read data as zero (for example `TTL ~4m 30s · Cache 99.70% · Hit`). For Claude Agent, a call whose cache writes are recorded as 1-hour-only with zero cache reads in its session record is estimated at 60 minutes instead of 5. Per-route findings are in [Cache TTL evidence](docs/readme/cache-ttl-evidence.md).
- **Privacy-safe diagnostics.** Copy operational diagnostics or an account-scoped quota summary without exporting credentials or session content.

### Compatibility

- OpenCode `>= 2.0.16 < 2.3.0`; the full Native integration requires OpenCode Desktop 2.2.1 or newer. Supported older hosts, including 2.2.0, retain the browser-dashboard fallback by default unless explicitly configured otherwise.
- **Upgrading with the provider split:** `enabledProviders: ["anthropic"]` no longer includes the Claude CLI login; add `"claude-agent"` to keep it. The legacy `"claude"` and `"claude-code"` aliases now select Claude Agent; use `"anthropic"` explicitly for the Anthropic API route. OpenCode Anthropic OAuth-only logins no longer produce subscription quota cards. A hidden or reordered Claude Code card may reappear once in its default position as the new Claude Agent card, its first poll starts without cached data, and one reset notice may be missed or repeated.
- Cache retention and future reuse cannot be verified from token counts alone; the displayed status and expiry are estimates, not proof of a physical provider cache.

## 1.3.0

The Native OpenCode Desktop release. Quota, analytics, models, and settings now live inside OpenCode Desktop, with a session-header quota slot and native notifications. The browser dashboard is now a fallback: on by default below OpenCode 2.2.0, off by default at 2.2.0 and newer.

### Added

- **Native OpenCode Desktop panel.** **Quota & Usage** opens a full side panel with Quota, Analytics, Models, and their project, session, provider, and model detail pages. No browser tab is required. The Native integration is available from **v1.3.0** and requires **OpenCode Desktop 2.2.0 or newer**.
- **Native Settings.** OpenCode Settings includes a **Quota & analytics** page for display, provider, request, temporal pricing, visibility, and card-order controls, plus the web dashboard switch and the canonical settings file.
- **Session header quota slot.** Compact rings show quota windows at a glance; open the slot for a combined preview of every visible provider and account, including reset countdowns.
- **Native notifications.** Low quota, exhausted quota, quota reset, and provider or API failures. A focused OpenCode window shows an in-app toast; a background window asks OpenCode for a system notification. The low-quota threshold and duplicate cooldown are configurable. Delivery is best effort while OpenCode Desktop is running, not exactly once.
- **Multiple providers and accounts.** Every signed-in account, seat, API key, or workspace keeps its own card.

### Improved

- **Session switching stays fast.** Moving between sessions reuses the same shared quota and analytics state instead of reloading the dashboard.
- **Quota cards, natively.** Provider marks, plan and account labels, remaining windows, reset countdowns, balance, spend, budget, and status rows use native Desktop presentation.
- **Peak and off-peak context.** The Quota header keeps its **Peak**, **Off-peak**, or **Mixed** status with the next change, and model detail pages keep their historical Peak and Off-peak split.
- **Analytics and Models.** Daily usage, projects, sessions, the session tree, provider and model breakdowns, and token and API-equivalent cost views are all available in the panel.
- **Settings layout.** Native controls and a clearer Settings layout make the shared options easier to scan and change.
- **Web dashboard default is version-gated.** Browser access stays on by default below OpenCode 2.2.0, where the Native panel does not exist. At 2.2.0 and newer it is off by default, including after an upgrade from 1.2.0 or earlier. An explicit `dashboard.enabled` in the canonical settings always wins. Web access remains loopback-only on port `4144` by default.

### Fixed

- **Smoother Native reconnect.** Recovering from a normal Desktop connection renewal no longer interrupts a healthy session or forces a full dashboard reload.
- **Quota indicators stay visible.** Header quota rings remain available across normal Desktop watch rotations instead of disappearing during routine connection maintenance.
- **Settings navigation stays connected.** Opening OpenCode Settings and returning to a session keeps the same dashboard connection, so the panel no longer shows a false `Connecting…`.

### Compatibility

- OpenCode `>= 2.0.16 < 2.3.0` and Node.js `22.13+` or `23.4+`.
- The Native Desktop integration is included from v1.3.0 and requires OpenCode Desktop 2.2.0+.
- The browser dashboard is on by default below OpenCode 2.2.0 and off by default at 2.2.0 and newer; an explicit `dashboard.enabled` value wins. It remains loopback-only.
- This package does not support OpenCode 1.

## 1.2.0

### Added

- **Live peak and off-peak status.** On the Quota page, providers whose published pricing has time-based rules now show a compact **Peak**, **Off-peak**, or **Mixed** status with the time of the next change. Open a status to see that provider's models grouped by their exact pricing policy, the upcoming windows or recurring weekly schedule in your local time zone, the current or next public-holiday exception, and whether the period raises, lowers, or leaves the API price unchanged. Z.ai plan schedules are described as quota points, never as a dollar price.
- **Historical peak and off-peak breakdown.** A model's detail page now splits each provider route's recorded tokens and API-equivalent cost into **Peak** and **Off-peak** rows for the selected range.
- **Temporal pricing controls.** Settings has a new **Temporal pricing** section that lists every provider with time-based pricing. A provider with a discovered account starts on; each switch keeps an explicit on or off choice.

### Improved

- **Estimates follow the price in effect at completion.** Recorded steps are priced with the peak or off-peak rate that applied when each step completed, instead of one current rate. Cached estimates are invalidated when the bundled pricing snapshot changes.
- **Pricing data ships with the package.** Time-based rules come from a pinned, validated `models.dev` snapshot inside the package, so status and historical estimates need no runtime network request.
- **Honest pricing labels.** A window that changes different token types by different multipliers is described as varying by token type instead of being shown as one multiplier.
- **Dollar values use `$`.** Monetary rows on quota cards render `$50.27` instead of `50.27 USD`. Other currencies keep their ISO code.

### Fixed

- **Settings rows stay aligned.** Labels, controls, and eye buttons keep their columns at narrow window widths instead of drifting out of alignment.
- **Hidden cards look hidden.** Cards turned off in Settings → Visibility are visibly subdued while editing.

### About peak and off-peak status

Peak and off-peak status appears only for providers whose published pricing defines time-based rules. A provider is **Mixed** when its models are in different states at the same moment, and **Unknown** when the applicable rule cannot be resolved; the dashboard does not guess a phase. Z.ai plan schedules that adjust quota points are kept separate from API price changes and are never presented as a dollar amount.

Historical peak and off-peak usage uses the completion time recorded for each step and the rule covering that instant. Steps that fall outside a known schedule, or on a route without a supported rule, stay out of the split instead of being assigned to one phase.

## 1.1.0

### Added

- **Models analytics.** A new Models view groups token usage by **Provider** or **Model**, with Provider listed first and used as the default. Its stacked chart ranks series by token volume and shows the five largest plus **Other**; the breakdown still lists every model or provider. Hover, keyboard focus, and click-to-pin emphasize the matching bars, legend entries, and rows.
- **Model and provider drilldowns.** Opening a model or provider row shows a detail page for that exact identity, charted against the opposite grouping. Breadcrumbs return to the Models grouping and range you came from.
- **API-equivalent cost estimates.** Analytics, Models, and project views now show a dollar estimate based on list prices, including a cost line over grouped charts and per-model, per-provider, and per-project totals. Each estimate has an explanation and calls out tokens that could not be priced.

### Improved

- **Clearer provider and model identity.** Recognized providers show their proper names and logos across cards, charts, lists, and detail headers. When two providers share a display name, their raw provider IDs are shown so they remain distinguishable; unknown and empty identities stay explicit instead of being merged silently.
- **Automatic workspace names.** OpenCode Console workspace display names now refresh automatically, so a renamed workspace no longer keeps its old label.
- **Honest cost status.** `Free` now appears only when every token in a total has a known zero price. Usage with no usable price is `Unpriced`; a mix of priced and excluded usage is `Partial estimate`; an empty total shows `—`. Unknown and unpriced token counts are excluded and reported rather than guessed.
- **Filtered Lifetime views.** Lifetime ranges now start from the earliest relevant activity: the first matching step for a filtered model or provider view, and the project's own first activity for a project view, instead of unrelated older history.
- **More readable charts.** Grouped charts support hover, keyboard focus, and click-to-pin emphasis with exact token and cost tooltips.

### Fixed

- **Quota card order updates immediately.** A saved card order applies to the quota data already on screen as soon as settings change, without waiting for or triggering another quota read.
- **Hide and unhide keeps position.** Hiding a card leaves the remaining cards in their saved order; unhiding restores the card at its saved rank without a quota re-read.
- **Authoritatively known Free routes keep historical estimates.** Historical usage on a provider/model route that is authoritatively known to have been Free keeps its `Free` estimate after the route is retired or drops out of the price catalog, instead of becoming `Unpriced`. This does not assign zero prices to other retired models; those remain `Unpriced` when no usable price is known.
- **Pricing refreshes keep unrelated prices.** Refreshing prices for one set of providers no longer discards prices for other providers and models.
- **Dense Session charts keep readable step labels.** Sessions with many steps always show the first and last step labels and reduce intermediate labels to avoid collisions. Every step remains plotted.
- **Provider grouping is listed first.** The Models grouping control now reads **Provider | Model**, matching the default view.

### About the cost estimate

The API-equivalent estimate multiplies recorded token usage by publicly listed model prices. It is **not** your subscription charge, invoice, or actual billed spend: plan pricing, credits, discounts, taxes, and provider billing adjustments are not included.

The estimate also depends on recorded model identity and available list prices. Prices can change over time and may be unavailable for some models; tokens without a usable identity or price are excluded, so a total can be partial even when it shows a dollar value.

### About historical attribution

Historical provider and model attribution depends on the raw provider and model identities stored by OpenCode for each usage record. When an identity is missing, usage stays explicitly unknown rather than being assigned to a guessed provider or model.
