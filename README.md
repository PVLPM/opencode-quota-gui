<p align="center">
  <img src="images/opencode-quota-gui-logo.webp" alt="OpenCode Quota GUI" width="480" />
</p>

# OpenCode Quota GUI

Quota, token usage, and analytics inside OpenCode Desktop. OpenCode Quota GUI adds a side panel, a session-header quota strip, and notifications to OpenCode. Everything is read and shown locally: there is no hosted service, no cloud account, and no remote usage store.

<p align="center">
  <a href="https://www.npmjs.com/package/opencode-quota-gui"><img alt="npm" src="https://img.shields.io/npm/v/opencode-quota-gui?style=flat-square" /></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square" /></a>
</p>

## OpenCode Desktop

The GUI described on this page ships in **1.5.1**. In **Quota & Usage** you get the same dashboard as 1.4.0, drawn as an embedded page in the side panel: Quota, Usage, Analytics and Inference. The gear in that page opens the full settings view in a dialog, and OpenCode Settings has one **Quota & Analytics** row with an **Open settings** button that opens the same view. The session header carries a quota strip: one round token per provider, each opening the panel for that session.

1.5.1 requires **OpenCode Desktop 2.6.4 or newer** (plugin contract 1.22). Users on older Desktops stay on `opencode-quota-gui@1.4.0`. The range this package declares is `>=2.6.4 <3` for `@opencode/plugin`.

The panel and the browser dashboard draw the same views from one shared answer, so a frame that is already reading never starts a second request: the quota cards, the Usage tab's account cards and their per-window plots, the Analytics and Inference rankings, and the drilldown that walks a project down to one session.

<p align="center">
  <img src="images/opencode-quota-gui_quota.png" alt="OpenCode Desktop with the Quota & Usage side panel showing provider account cards, remaining quota windows, and reset countdowns" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="images/opencode-quota-gui_session.png" alt="Session analytics in the panel showing scoped context, cumulative and cache-rate series with user-prompt markers, longest idle and high-reuse gaps, and a session tree listing each session's agent, model, cache rate and tokens" />
      <br />
      <sub><strong>Session analytics</strong> - scoped context, cumulative and cache-rate series with prompt markers, and a session tree with model and cache columns.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="images/opencode-quota-gui_providers.png" alt="Inference analytics grouped by provider with a stacked token chart, an API-equivalent cost line, and a cost and token breakdown by provider and model" />
      <br />
      <sub><strong>Inference by provider</strong> — token and API-equivalent cost breakdown by provider and model.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="images/opencode-quota-gui_analytics.png" alt="Daily token usage with total tokens, an API-equivalent estimate, a stacked daily chart with cache hit rate, and project token totals" />
      <br />
      <sub><strong>Daily analytics</strong> — daily token usage, cache hit rate, and project totals.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="images/opencode-quota-gui_slot.png" alt="Session header quota rings with the combined quota preview popup open, listing each provider's windows and reset countdowns" />
      <br />
      <sub><strong>Header quota strip</strong> — at-a-glance quota rings with the combined preview open.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/PVLPM/opencode-quota-gui/main/images/opencode-quota-gui_composer_pill.png" alt="OpenCode composer cache observation popover showing per-session cache reuse and estimated TTL" width="320" />
      <br />
      <sub><strong>Cache pill</strong> — measured cache-read share, estimated TTL, and recent session or agent observations. TTL is not a provider-confirmed expiry.</sub>
    </td>
  </tr>
</table>

## What you get

The panel is the surface this GUI is built around: Quota, Usage, Analytics and Inference, all in OpenCode Desktop, with the full settings view one click away. A header strip and a composer pill put the same answers beside the session you are working in.

**Fallback:** the browser dashboard is still included, off by default. If the panel gives you trouble, [turn it on](docs/readme/configuration.md#web-dashboard).

## Features

- **Panel:** Quota, Usage, Analytics and Inference live in OpenCode Desktop, with project, session, provider, and model drilldowns in the same side panel. The gear opens the full settings view in a dialog.
- **Header quota strip:** one round token per provider, with up to three rings and the provider's logo in the middle, and no percentage figures. Hovering shows the preview card with the provider's rows and next resets. Selecting a token opens the panel for that session, and a read that failed draws a single warning mark that says why.
- **Native notifications:** low quota, exhausted quota, quota reset, and provider or API failures. A focused window shows an in-app toast; a background window asks OpenCode to notify you. Set the low-quota threshold and duplicate cooldown in Settings.
- **Quota by provider account:** provider logos with plan, account, or workspace labels, and one card per signed-in account, seat, API key, or workspace. Multiple logins for one provider each get their own card. Cards show the quota and rate-limit windows, reset countdowns, and balance, spend, budget, or status rows the integration supports. OpenAI cards can add banked resets and credits; Claude Agent cards can show read-only saved resets; Cursor can estimate from local history; Alibaba Coding Plan reads quota from the Bailian CLI. The active login is marked `(active)`.
- **Usage:** a **Usage** tab beside **Quota** with its own range selector — `Current`, `24h`, `7d`, `30d`, and `lifetime` — working from the stored observation history. One card per account carries the identity line, one step chart per quota window with that window's latest observed balance and monitored usage, the recorded tokens and API-equivalent cost the range holds, and an expandable model breakdown; one legend below the cards explains the plots, runway, and resets. A range with no activity says so; while a newer read is on its way the card marks its latest balance and recorded figures busy. A history read that did not land leaves the last answer on screen under the topbar's `Data may be stale` mark; a recorded-activity read that fails shows `Recorded activity unavailable` on a card with no recorded figures yet, and a card that already has them keeps them too, still with that sentence.
- **Local quota history:** the readings the provider poll already collects are stored in the plugin's own `usage-history.sqlite`, so the Usage tab, the rankings and the drilldown add no provider requests and upload nothing.
- **Usage history import (opt-in):** **Claude Code** and **Codex** local transcripts can add their recorded tokens to Usage totals, with OpenCode's own records as the baseline. Both switches are off by default, a turn is not counted twice, and each harness's imported history can be deleted on its own from Settings.
- **Peak and off-peak pricing:** for providers whose published rules define time-of-day pricing, the Quota header shows **Peak**, **Off-peak**, or **Mixed** with the next change, a per-model schedule in your local time, and holiday exceptions. Model detail pages split each provider route's historical tokens and API-equivalent cost into Peak and Off-peak rows.
- **Analytics:** token usage over `24h`, `7d`, `30d`, or `lifetime`: a stacked token chart with its cache hit rate, the projects ordered by activity or tokens, and the same steps grouped by provider or by model with their token and API-equivalent cost figures. Open a project for its root sessions, then a session for its own tree.
- **Inference:** a ranking of tokens and API-equivalent cost grouped by provider or model. Use the Provider/Model switch, sort by cost or tokens, and open a row for the other dimension's own figures.
- **Drilldowns:** Analytics → project → session, and Inference → provider or model, with working back navigation.
- **Session detail:** own tokens, steps, cache share and the subtree's totals, then the session tree with each session's agent, model, tokens and steps.
- **API-equivalent estimates:** list-price estimates for recorded tokens, using the peak or off-peak rate that applied when each step completed, shown beside token totals in Analytics, Inference, projects, providers, and models. They are estimates, not subscription spend.
- **Customization:** used or remaining percentages, label style, row detail, provider selection, refresh interval, request timeout, card order, per-card or per-row visibility, and which providers show peak and off-peak status. Custom quota providers and pricing fallbacks live in the canonical config.
- **Local-first operation:** no cloud account and no hosted sync; the plugin reads OpenCode data on this machine. The optional browser dashboard binds only to `127.0.0.1`. Reset-aware retry can hold a request until the provider's used-up quota window resets; turn it off with `waitForQuotaReset: false`. Opt-in auto-resume can instead send one `continue` after a quota-limited session's window resets.

## Quick start

Install the plugin through OpenCode:

```bash
opencode plugin add opencode-quota-gui
```

That adds this entry to your OpenCode configuration, keeping the other plugins that are already there:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-quota-gui"]
}
```

OpenCode installs the configured npm plugin itself; you do not need a separate `npm install`. If you prefer to edit the config manually, add the same `opencode-quota-gui` entry to the plural `plugins` array in `~/.config/opencode/opencode.json(c)` or a project `opencode.json(c)`.

Then open **Quota & Usage** in OpenCode Desktop. The panel, the header strip and the composer pill ship in **1.5.1**, which requires **OpenCode Desktop 2.6.4 or newer** (plugin contract 1.22).

The browser dashboard default follows the OpenCode host version, and this package's own peer range starts at **2.6.4**, so on every host it supports, the dashboard is off by default and an explicit `dashboard.enabled` value is what turns it on. That value always wins. When it runs, it is served on `127.0.0.1` at `dashboard.port` (default `4144`). To pin the behavior either way, edit the canonical settings file and restart OpenCode:

```jsonc
{
  "dashboard": {
    "enabled": true,
    "port": 4144
  }
}
```

`true` forces web access on and `false` keeps it off. Then open <http://localhost:4144/quota>. The first page may show an empty dashboard until OpenCode has loaded the plugin and discovered a provider account. The path and platform overrides are in [Configuration](docs/readme/configuration.md#web-dashboard).

Requirements: OpenCode `>=2.6.4 <3` and Node.js `22.13+` or `23.4+`. The GUI is a Psychoscript plugin folder that OpenCode Desktop 2.6.4 and newer (plugin contract 1.22) load from this package, and it ships in **1.5.1**. This package does not support OpenCode 1 or OpenCode Desktop 2.5 and older; users on older Desktops stay on `opencode-quota-gui@1.4.0`. See [OpenCode version support](#opencode-version-support).

## Psychoscript panel

In OpenCode Desktop 2.6.4+, **Quota & Usage** opens 1.4.0's dashboard as an embedded page in the side panel. The gear in that page opens the full settings view in a dialog, and OpenCode Settings has one **Quota & Analytics** row with an **Open settings** button that opens the same view. The session header carries the quota strip: round tokens with up to three rings and the provider's logo, and no percentages, placed beside OpenCode's own context indicator. Hovering a token shows the preview; selecting one opens the panel for that session. A window too narrow for the panel shows a short notice with a button that opens the dashboard in a dialog.

- **Quota:** cards for discovered provider accounts, ordered and grouped by provider. Each card shows the provider mark, plan and account or workspace labels, the rows the integration supports, a compact percentage bar for percentage rows, reset countdowns, and card-local errors. OpenAI cards can include banked resets and credits. Multiple logins for one provider get their own cards, and the active login is marked `(active)`. For providers with time-based pricing, the header shows live peak and off-peak status; open a status for its schedule, next change, and holiday exceptions.
- **Usage:** the second tab, with its own range selector and 1.4.0's cards: one per account, with the provider's mark, plan and account labels, one step chart per quota window showing that window's stored readings, its latest observed balance and its monitored usage, the recorded tokens and API-equivalent cost over the range, and an expandable model breakdown. A single legend below the cards explains the dots, the runway projection and the reset marks; while a newer read is on its way the card marks its latest balance and recorded figures busy. A history read that did not land leaves the last answer on screen under the topbar's `Data may be stale` mark, while a recorded-activity read that fails shows `Recorded activity unavailable` on a card with no recorded figures yet; a card that already has them keeps them too, still with that sentence.
- **Analytics:** the range's stacked token chart with its cache hit rate, legend and per-bucket tooltip, then its projects ordered by activity or tokens. A project's row and a bucket of the chart share one selection, so pointing at either shows that project's share of the stack. Below them, the grouped breakdown by provider or model, a project's roots, and finally one session; every level ends with the activity the range recorded, per account.
- **Inference:** the ranking by provider or by model, with token and API-equivalent cost figures. Use the Provider/Model switch and sort by cost or tokens; a row opens the other dimension's children.
- **Session:** the opened session and its descendants: own tokens, steps, cache share and the subtree's totals, then the session tree with each session's agent, model, tokens and steps.
- **Settings:** the gear in the panel, or OpenCode Settings → **Quota & Analytics** → **Open settings**, opens the full settings view in a dialog: display, provider, request, temporal pricing, visibility, and card-order controls, plus the web dashboard switch, the canonical settings file, any reported configuration issues, and build information.

The panel follows you between sessions: switching sessions reuses the same shared quota and analytics state instead of starting over, and header quota indicators stay in place across OpenCode Desktop's normal dashboard watch rotations.

The composer carries a **cache pill** above the session's input: `Cache 24%`, the share of this session's prompt tokens that came from cache. Its tone follows two thresholds and nothing else — 90% or more is a hit and draws as success, under 50% is a miss and draws as a warning, and between them the capsule stays neutral. It shows nothing at all until the session's own totals have arrived, so the row never holds a placeholder. Select it to open the session and reveal the panel. There is no countdown and no expiry estimate here: a cache's lifetime is the provider's, and no supported host reports it.

Native notifications cover low quota, exhausted quota, quota reset, and provider or API failures. The low-quota threshold and duplicate cooldown are configurable in Settings. A focused window shows an in-app toast; a background window asks OpenCode to notify you. The model-change toast has its own Settings toggle and does not control cache mismatch detection. Delivery is best effort, not exactly once.

## Usage view

**Usage** is the second tab of the panel, beside **Quota**, and the browser dashboard keeps the same route at `/usage`. It reads the quota history the existing provider poll already records, so opening it makes no provider request, and nothing it shows leaves this machine.

<p align="center">
  <img src="images/opencode-quota-gui_usage.png" alt="Usage view: OpenCode Go and Claude Agent cards with per-window charts, runway forecasts and recorded cost" width="640" />
</p>

The tab carries its own range selector — `Current`, `24h`, `7d`, `30d`, and `lifetime`, with `Current` the default. Every range is measured from the plugin's own stored history, so switching it re-reads that history and asks no provider anything.

What it draws is 1.4.0's account cards, one per account: the provider's mark, plan and account labels; one step chart per quota window, with that window's name, its latest observed balance, the monitored usage the range observed, and the recorded tokens and API-equivalent cost that window holds; and an expandable model breakdown for the card. A harness whose activity no card of its billing provider covers keeps its own section, and one legend below every card explains the plots — the dots, the monitoring gaps, the amber runway projection and the green reset marks. A range with no activity says so.

A model without a cache-read price has its prompt-cache hits charged at the input price, so that cost can only be too high: it prints `≤ $3.92` and the figure beside it names the model that lacks the price. A total that leaves unpriced tokens out prints `≥` instead, because the excluded tokens are the larger unknown.

**Imported history** is off by default. Turning on **Claude Code** or **Codex** under Settings → **Usage history import** adds the tokens recorded in that harness's local transcripts to Usage totals only; Quota, Analytics, and Inference keep reading OpenCode's own records. OpenCode stays the baseline: a harness's activity is added to the card that bills it, so Claude Code lands in the Claude Agent card and Codex in the OpenAI card, or keeps its own section when no card of that provider exists. A Claude Code invocation OpenCode already recorded is skipped, so one turn is counted once. Only timestamps, models, effort and token counts are read (Codex also contributes its quota readings); prompts, responses, and paths are not stored. Each harness's import can be deleted on its own from Settings.

## Optional browser dashboard

The browser dashboard is a fallback for when the panel gives you trouble, not the primary surface. Its default follows the OpenCode host version: on supported hosts below **2.2.1**, including **2.2.0**, it is on by default because the full Native panel requires 2.2.1 or newer; at **2.2.1 or newer** it is off by default. An explicit `dashboard.enabled: true` or `false` in the canonical settings always wins. If the host version is missing or unparseable, the automatic fallback fails closed; a valid explicit setting still applies. A malformed canonical config or invalid setting also fails closed. When it runs, it is served on `127.0.0.1` at the fixed `dashboard.port` (default `4144`) only. It does not listen on network interfaces, does not fall back to another port, and has no cloud component. Local port forwarding, proxy configuration, or another process running on the same machine is outside this guarantee.

The browser view exposes the same product areas:

- **Quota:** provider account cards with the same rows, labels, reset countdowns, and peak and off-peak status as the Native panel.
- **Usage:** the same account cards and per-window charts, behind the Quota and Usage tabs, with the same range selector.
- **Analytics:** total tokens and API-equivalent estimate for the selected range, a stacked token chart with cache hit rate, and projects ordered by activity or tokens.
- **Inference:** token usage and API-equivalent cost grouped by provider or model, with detail pages for each.
- **Session:** the opened session and its descendants, with per-step context and cumulative token charts, own-session and whole-tree totals, compaction markers, and a session-tree table.
- **Settings:** the same shared settings form and canonical settings file information.

The routes are real URLs, so reload and browser back/forward work:

- `/quota` — provider account cards
- `/usage?range=7d` — one card per account with one chart per quota window; `range` accepts `current` (the default), `24h`, `7d`, `30d`, and `lifetime`
- `/analytics?range=7d` — token usage and projects
- `/models?range=30d` — usage grouped by provider; add `&group=model` for model grouping
- `/project/<id>?range=30d` — one project and its sessions
- `/session/<id>` — one session tree
- `/settings` — dashboard settings

## Scope and limitations

- **Tokens are not quota.** Quota cards show provider-reported quota, rate-limit, balance, spend, budget, or status values, plus documented local estimates for some providers. Analytics shows token activity recorded by OpenCode on this machine. A token total does not measure remaining quota, and a quota reset does not clear token history. Provider quota can include usage from outside OpenCode, while local analytics cannot see that usage.
- **Cost estimates are not bills.** The API-equivalent figure applies list prices to recorded tokens. It is not subscription spend, an invoice, or a reconciliation of what a provider charged; plan pricing, credits, discounts, taxes, and provider billing adjustments are not applied.
- **`Free`, `Unpriced`, and unknown tokens are distinct.** `Free` appears only for a non-empty total whose every token has an explicit zero list price. Unpriced or unknown tokens are excluded from the estimate; a mixed total is marked `Partial estimate`, and a non-empty total with no priced tokens is `Unpriced`, never `Free` or `USD 0`. A model with a missing or unrecognized identity or price can make a total partial or unpriced.
- **Coverage is local and provider-limited.** Analytics covers completed steps in the local OpenCode database; other machines, other clients, deleted sessions, and activity not recorded as completed steps are absent. Historical provider/model attribution depends on the raw identities OpenCode stored. Provider coverage and plan support vary: some APIs expose only balance, spend, budget, or status, and a card cannot invent quota that the provider does not return. Cursor's local-history billing-cycle estimate is not an official provider total. Alibaba Coding Plan uses quota reported by the Bailian CLI.
- **Native and browser surfaces.** The panel, strip and pill require OpenCode Desktop 2.6.4+ (plugin contract 1.22) and ship in 1.5.1. The optional browser dashboard binds to `127.0.0.1`; it is not a hosted service, and the package has no TUI.

## Providers

Most providers work automatically once you log in through OpenCode. A **Needs setup** link points to the extra step. Provider data is collected by the plugin inside the OpenCode host; the plugin does not run a separate polling service. Quota cards use provider marks and plan, account, or workspace labels; each signed-in account, seat, API key, or workspace gets its own card, and the active login is marked `(active)`. OpenCode Console workspace display names refresh automatically.

### Pre-configured American providers

<details open>
<summary><strong>Personal</strong></summary>

| Provider       | Auth/setup                                                     | Data from        | Reports            |
| -------------- | -------------------------------------------------------------- | ---------------- | ------------------ |
| Anthropic      | [API key](docs/readme/providers.md#anthropic)                  | Observed headers | Rate limits        |
| Claude Agent   | [Needs setup](docs/readme/providers.md#claude-agent)           | Local CLI/OAuth  | Quota              |
| Chutes AI      | Automatic                                                      | Remote API       | Quota              |
| Cursor         | [Needs setup](docs/readme/providers.md#cursor)                 | Local estimate   | Budget and spend   |
| GitHub Copilot | Automatic                                                      | Remote API       | Budget and usage   |
| Google AGY     | [Needs setup](docs/readme/providers.md#google-agy-quick-setup) | Remote API       | Quota              |
| Kilo Gateway   | Automatic                                                      | Remote API       | Quota and balance  |
| NanoGPT        | Automatic                                                      | Remote API       | Quota and balance  |
| Ollama Cloud   | Automatic                                                      | Remote API       | Quota and balance  |
| OpenAI         | Automatic                                                      | Remote API       | Quota              |
| OpenCode Go    | Automatic                                                      | Remote API       | Quota              |
| OpenCode Zen   | Automatic                                                      | Remote API       | Budget and balance |
| OpenRouter     | Automatic                                                      | Remote API       | Key limit + spend  |
| Synthetic      | Automatic                                                      | Remote API       | Quota              |
| xAI SuperGrok  | Automatic                                                      | Remote API       | Quota              |

</details>

<details>
<summary><strong>Business / Enterprise</strong></summary>

| Provider       | Auth/setup                                                     | Data from        | Reports            |
| -------------- | -------------------------------------------------------------- | ---------------- | ------------------ |
| Anthropic      | [API key](docs/readme/providers.md#anthropic)                  | Observed headers | Rate limits        |
| Claude Agent   | [Needs setup](docs/readme/providers.md#claude-agent)           | Local CLI/OAuth  | Quota              |
| Chutes AI      | Automatic                                                      | Remote API       | Quota              |
| Cursor         | [Needs setup](docs/readme/providers.md#cursor)                 | Local estimate   | Budget and spend   |
| Gemini CLI     | [Needs setup](docs/readme/providers.md#gemini-cli)             | Remote API       | Quota              |
| GitHub Copilot | [Needs setup](docs/readme/providers.md#github-copilot)         | Remote API       | Budget and usage   |
| Google AGY     | [Needs setup](docs/readme/providers.md#google-agy-quick-setup) | Remote API       | Quota              |
| NanoGPT        | Automatic                                                      | Remote API       | Quota and balance  |
| OpenAI         | Automatic                                                      | Remote API       | Quota              |
| OpenCode Zen   | Automatic                                                      | Remote API       | Budget and balance |
| OpenRouter     | Automatic                                                      | Remote API       | Key limit + spend  |
| Synthetic      | Automatic                                                      | Remote API       | Quota              |
| xAI SuperGrok  | Automatic                                                      | Remote API       | Quota              |

Gemini CLI works only with Gemini Code Assist Standard or Enterprise (organization) accounts. Personal Google users should use Google AGY.

</details>

### Pre-configured Chinese providers

<details open>
<summary><strong>Personal</strong></summary>

| Provider                    | Auth/setup                                                          | Data from     | Reports            |
| --------------------------- | ------------------------------------------------------------------- | ------------- | ------------------ |
| Alibaba Coding Plan         | [Needs setup](docs/readme/providers.md#alibaba-coding-plan)         | Official CLI  | Quota              |
| Alibaba Personal Token Plan | [Needs setup](docs/readme/providers.md#alibaba-personal-token-plan) | Official CLI  | Quota              |
| DeepSeek                    | Automatic                                                           | Remote API    | Balance and status |
| Kimi Code                   | Automatic                                                           | Remote API    | Quota              |
| Kimi Code (CN)              | Automatic                                                           | Remote API    | Quota              |
| MiniMax Token Plan          | Automatic                                                           | Remote API    | Quota              |
| MiniMax Token Plan (CN)     | Automatic                                                           | Remote API    | Quota              |
| Xiaomi MiMo                 | [Needs setup](docs/readme/providers.md#xiaomi-mimo)                 | Dashboard API | Quota and balance  |
| Z.ai Coding Plan            | Automatic                                                           | Remote API    | Quota              |
| Zhipu Coding Plan           | Automatic                                                           | Remote API    | Quota              |

</details>

<details>
<summary><strong>Business / Team</strong></summary>

| Provider                | Auth/setup | Data from  | Reports |
| ----------------------- | ---------- | ---------- | ------- |
| Kimi Code               | Automatic  | Remote API | Quota   |
| Kimi Code (CN)          | Automatic  | Remote API | Quota   |
| MiniMax Token Plan      | Automatic  | Remote API | Quota   |
| MiniMax Token Plan (CN) | Automatic  | Remote API | Quota   |
| Zhipu Coding Plan       | Automatic  | Remote API | Quota   |

These show only your own member API key's usage, not the whole organization's.

</details>

### Custom providers

A custom provider can read a supported quota API or estimate usage from your local OpenCode history. Define it in the global canonical settings file under `quotaProviders`; see the [custom-provider guide](docs/readme/providers.md#custom-providers) for the complete schema, adapter rules, and security limits. The settings view does not create provider definitions.

## Settings and privacy

The plugin reads only the canonical file at runtime:

```text
~/.config/opencode/opencode-quota-gui/config.jsonc
```

`$XDG_CONFIG_HOME/opencode` replaces `~/.config/opencode` when `XDG_CONFIG_HOME` is set, and `OPENCODE_CONFIG_DIR` replaces the global OpenCode config folder. The sibling `config.json` is not read, converted, or imported; it is preserved unchanged. Changes made in `Settings` write to this canonical file. Settings values, source labels, the port, and visibility lists come only from the canonical file and defaults, regardless of whether OpenCode uses `opencode.json` or `opencode.jsonc`. Selecting a project install in `init` adds only the project OpenCode plugin entry; behavior settings remain global. Inherited legacy values are available only through the separate import preview.

- **Legacy import:** when a global legacy OpenCode Quota source exists, Settings can preview and copy seven compatible keys: `percentDisplayMode`, `percentLabelStyle`, `enabledProviders`, `minIntervalMs`, `requestTimeoutMs`, `accountingDetail`, and `waitForQuotaReset`. The import is read-only for the source; files stay byte-for-byte untouched. Custom provider definitions are not imported, so copy `quotaProviders` into the canonical file yourself.
- **Auto-resume on quota recovery:** off by default (`autoResumeOnQuotaRecovery`). When on, a session that terminally fails on a provider quota limit gets one `continue` prompt after the failed route's exhausted primary window is observed as reset, following two minutes of inactivity (temporary check failures keep it pending; they never authorize it), and only if the session is still failed, idle and on the same model. It appears as a user message, never replays tool actions, and is dropped if OpenCode or the plugin restarts. One resume is consumed per user-initiated execution; a quota failure after that `continue` waits for a fresh user prompt. Evidence must be bound to one verified identity: an active OpenCode account row, or, for a route whose adapter exposes no account rows, the provider cache identity. Supported: Claude Agent, Copilot, OpenAI, Synthetic, Chutes, Z.ai, Zhipu, NanoGPT, MiniMax Token Plan, MiniMax Token Plan (CN), xAI, OpenCode Go, OpenCode Zen, Ollama Cloud. A route whose provider registration has no auto-resume contract is rejected before the live quota probe and is not polled. Claude Agent's known untyped five-hour and weekly subscription-limit messages are recognized, but only the independent observation of the applicable window exhausted for the same Claude identity can authorize the continuation; native retry is unchanged. The full eligibility matrix and exclusions are in [configuration](docs/readme/configuration.md#auto-resume-on-quota-recovery).
- **Visibility:** hiding a provider or row is presentation only and never changes polling or provider data. Opaque card and row IDs in `dashboard.hiddenCards` and `dashboard.hiddenRows` are internal identifiers: use **Settings → Visibility** to manage them instead of editing or deriving IDs by hand.
- **Temporal pricing:** `dashboard.temporalProviderOverrides` stores sparse per-provider on/off choices for the live peak and off-peak status in the Quota header. A provider with a discovered account is shown by default; an explicit choice wins. Hiding a status is presentation only and never changes polling, quota values, or recorded usage.
- **Web dashboard (optional fallback):** on by default below OpenCode 2.2.1 (including 2.2.0) and off by default at 2.2.1 and newer. An explicit `"dashboard": { "enabled": true }` or `"dashboard": { "enabled": false }` in the canonical file always wins. When enabled, the browser UI is served on `127.0.0.1` at `dashboard.port` (default `4144`), and the server never falls back to another port. Missing/unparseable host versions and malformed or invalid canonical settings fail closed when the switch is absent. Changes apply after an OpenCode restart.
- **Browser storage:** the dashboard uses browser-local storage for display state such as the selected range and a visibility-catalog cache. It does not use cross-site cookies.
- **Local data:** the plugin reads OpenCode's local configuration and login data through OpenCode, plus OpenCode's local session database for usage and session views. Provider quota checks use the provider's API or the documented local CLI or companion plugin. Token pricing can come from the bundled snapshot or `models.dev` at runtime. Peak and off-peak rules ship in the bundled snapshot and are evaluated locally.
- **Usage history:** the quota readings the provider poll collects are stored in the plugin's own `usage-history.sqlite` in its private state folder, beside the SQLite `analytics.sqlite` index. The file is written from readings the poll already made, adds no provider requests, and is never uploaded. **Settings → Usage history import** holds the two opt-in import switches, one per harness; deleting a harness's imported history keeps the readings this plugin observed itself.
- **OpenTelemetry (optional):** off by default. Set `"telemetry": { "enabled": true }` in the canonical file to publish two gauges, `opencode.quota.consumed` and `opencode.quota.cache.age`, through the `@opentelemetry/api` global `MeterProvider` that your host process configures. The plugin does not create a `MeterProvider`, exporter, collector, or metrics endpoint, sends no metrics by itself, and makes no extra provider requests for telemetry. Metric names and attributes are not a public API. See [External integration](docs/readme/external-integration.md#optional-opentelemetry-advanced-host-owned).
- **No hosted service:** this project has no cloud account, hosted dashboard, or remote usage store. The local server permits only loopback hosts and origins and sends no CORS headers.
- **Build details:** Settings → About reports the embedded Version, Build, and Contract. A build or contract mismatch means the page and server plugin are from different builds; restart OpenCode, then reload the page. Reinstall the same package if it persists.

See [Configuration](docs/readme/configuration.md) for every supported settings key and the custom-provider rules.

## Installing and updating

The normal install is the [Quick start](#quick-start) plugin entry. To update, let OpenCode resolve the same `opencode-quota-gui` entry again, then restart OpenCode. After an update OpenCode asks once to enable the plugin again. If you pin a version in `plugins`, update that version explicitly.

Optional maintenance commands are available for people who want a previewed config or cache cleanup:

```bash
npx opencode-quota-gui init --dry-run
npx opencode-quota-gui update --dry-run
npx opencode-quota-gui update --yes
```

`init` and `update` are maintenance only: `init` is a guided setup for the plugin entry, canonical GUI settings, and the OpenCode config location, and it is not required. `update` previews safe plugin-entry and package-cache maintenance; it does not install or upgrade the npm package for you. Neither command queries providers, displays quota, or produces a report, and neither reads or prints credential values.

For a local build or release candidate, build the checkout and point the optional `OPENCODE_QUOTA_PLUGIN_SPEC` override at the absolute `file:` URL of the packed artifact before running `init`. Local plugin entries and release tarballs are documented in [Manual install](docs/readme/manual-install.md). Update behavior and rollback notes are in [Updating safely](docs/readme/updating.md).

## OpenCode and upstream compatibility

This project has no TUI panel, terminal quota interface or reports, slash command, tool, report hook, or status line, and it produces no report message, marker, or metadata contract. The `init` and `update` commands described above are maintenance only, not a quota interface. The server plugin owns dashboard data, credentials, and reset-retry lifecycle; its dashboard RPC supports the Native Desktop GUI.

It is independent of the upstream `@slkiser/opencode-quota` package. The two packages may be configured at the same time, and there is no dependency or conflict guard between them. Each owns its configuration and private state; this package writes under the `opencode-quota-gui` namespace and does not migrate, rewrite, or delete upstream configuration, cache, or credential files.

The browser dashboard default follows the OpenCode host version: it is on by default below 2.2.1 (including 2.2.0), where the full Native panel is unavailable, and off by default at 2.2.1 and newer. An explicit `dashboard.enabled` value in the canonical settings always wins. Either way, the server stays loopback-only on `127.0.0.1`.

Use the upstream project if you want its terminal surfaces. Use this project if you want quota and usage inside OpenCode Desktop. See [Updating safely](docs/readme/updating.md) for migration and coexistence details.

## OpenCode version support

OpenCode Desktop 2.6.4 and newer (plugin contract 1.22) load this package's `./gui-experimental` entry as a Psychoscript plugin folder: `plugin.toml` plus the CommonJS `init.js` the host runs itself. **1.5.1 is the release that carries that folder.**

OpenCode Desktop 2.5 and older do not load this folder, so 1.5.1 does not appear there. Users on those Desktops stay on `opencode-quota-gui@1.4.0`. The ranges this package declares are `@opencode/plugin` `>=2.6.4 <3` and Node.js `22.13+` or `23.4+`.

## Support

- [Manual install](docs/readme/manual-install.md)
- [Configuration](docs/readme/configuration.md)
- [Providers](docs/readme/providers.md)
- [Troubleshooting](docs/readme/troubleshooting.md)
- [External integration](docs/readme/external-integration.md)
- [Updating safely](docs/readme/updating.md)
- [Open a bug or feature request](https://github.com/PVLPM/opencode-quota-gui/issues)

When reporting a problem, include your OpenCode version and the Version, Build, and Contract shown in Settings → About. Do not paste credentials, tokens, private paths, or raw provider responses.

Outside references: [OpenCode v2 docs](https://opencode.ai/v2/docs/) · [OpenCode v2 config](https://opencode.ai/v2/docs/config/) · [OpenCode v2 plugins](https://opencode.ai/v2/docs/plugins/) · [models.dev pricing data](https://models.dev/) · [Node.js downloads](https://nodejs.org/en/download)

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request. In short: open an issue first, run `pnpm verify`, keep the fix focused, and include before-and-after screenshots for any visible change. Credentials, account identifiers, and private paths must be redacted.

## Acknowledgements and license

This project is MIT-licensed and is derived from the upstream [opencode-quota](https://github.com/slkiser/opencode-quota) project (MIT). Upstream history, copyright, and license notices are preserved. It is not built by the OpenCode team and is not affiliated with OpenCode or any provider listed above.

Provider names and plan names belong to their owners. Pricing data is provided by [models.dev](https://models.dev/). See [LICENSE](LICENSE) for the full text.

## Contributors

Thanks to everyone who has contributed to this repository.

<a href="https://github.com/PVLPM/opencode-quota-gui/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PVLPM/opencode-quota-gui" alt="Contributors to PVLPM/opencode-quota-gui" />
</a>

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=PVLPM/opencode-quota-gui&type=date&legend=top-left)](https://www.star-history.com/#PVLPM/opencode-quota-gui&Date)
