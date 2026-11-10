# Operations Console (web UI)

The panel's main UI. It replaces the original minimal panel; the original stays reachable at `/legacy/`.

* **Route map:** `/` → console (`rootUi: 'console'`), `/legacy/` → previous panel, `/next/` → console preview (always available). The default is chosen by `ORCHESTRATOR_PANEL_ROOT_UI=console|legacy` (panel service environment); `createPanel({rootUi})` in code.
* **Stack:** vanilla ES modules, no build step, no dependencies, no CDN. Files live in `src/panel/console/` (nested, served by a strict static handler: segments `[a-z0-9._-]`, ≤5 deep, only `.html .js .css .svg`, never symlinks). The old `src/panel/public/` stays flat.
* **CSP (unchanged):** `default-src 'self'; style-src 'self'; script-src 'self'`. No inline script/style, no `style=""` attribute (dynamic styles go through the CSSOM), no HTML-string sinks (`innerHTML` & friends are banned by a source-scan test), no external origins.
* **Navigation:** OPERATE (Overview, Tasks, Runs) · RESOURCES (Providers, System) · ASSURE (Security, Events) · WORKSPACE (Projects, Settings). Deep links: `#/tasks/<id>/dag?drawer=node:<key>`, `#/runs/<callId>`, `#/providers/claude`, `#/events?category=security&severity=error`.
* **Rendering:** every view is a pure function `render(model)`; `core/morph.js` patches the DOM in place (focus, scroll, open `<details>`, drawer, tab and selection survive SSE refreshes). Behaviour is attached by delegation (`data-act`, `data-href`), never per element.
* **Honesty rules (kept from the old panel):** UNKNOWN ≠ 0, estimated ≠ reported, stale ≠ current, a worker that is offline means nothing is running (live runs come from the heartbeat only). Estimates are labelled **Tahmini**.

## Read APIs added for the console (all GET, session required, no schema change)

| Endpoint | Purpose |
|---|---|
| `/api/runs`, `/api/runs/<callId>` | one model/provider invocation, reassembled from events by `callId` (+ usage ledger, + heartbeat for live runs); cursor pagination |
| `/api/events?v=2` (+ `/api/events/<id>`) | explorer: category, severity, type, task, provider, node, call, text, time; cursor / follow; facets. Classification in `src/panel/event-catalog.ts` |
| `/api/security` | posture (worker-reported effective settings + sandbox/containment probe), 24 h protection coverage, security events, protected paths, known limits |
| `/api/providers`, `/api/providers/<p>` | one entity: availability, policy, capacity, quota, stats, models, success data, adaptive state, reservations, usage |
| `/api/quota/history`, `/api/quota/reservations`, `/api/usage/series` | trend data; depletion **estimate** only with enough data |
| `/api/system` | worker/panel/build identity, DB, maintenance, scheduler (+ guard), resources (10 min history), queue by reason, updates |
| `/api/projects`, `/api/projects/detail` | projects **derived** from the pinned Git root, else the nearest `.git` ancestor, else the directory |
| `/api/attention` | items that need a human (typed `kind` + `params`; the UI owns the wording) |
| `/api/settings`, `/api/search` | settings read model (file vs running worker); palette search |
| `/api/tasks/<id>` | now also: policy + effective policy, budget, forecast, metrics, outcome, report, commit withheld, Git trust, node details, **retry advice** |
| `/api/tasks?…` | project / provider / outcome / time filters, sorting, per-row project, node counts, protection counts |
| `/api/worker` | active calls with `callId`/`pid` (≤64) |

Worker side: the heartbeat now carries `effective` (the configuration the running worker loaded) and `probes` (sandbox / containment capability results). `counters.ready` of the capacity report is no longer a fixed probe value (`ready:null, readyAssumed:64`).

## Writes (unchanged surface, stricter guards)

* new task (prompt, project, priority, policy incl. budgets), pause / resume / cancel / retry, scheduler mode + agent cap (idle guard, maintenance lock, backup, atomic write, restart, heartbeat verification, rollback, audit).
* Every control request may carry `expectStatus` (stale screens are refused with `409 stale_state`).
* **Retry is enforced server-side** from the same advice the UI renders (`src/panel/retry-advice.ts`): unverified cleanup and partial work need explicit acknowledgements; an exhausted call budget without room for plan+node+final is refused (`409 retry_blocked`); retries are audited (`task_retry_requested`).
* Never offered in the UI: raw config / DB editing, verification commands or paths, sandbox paths / binary, weakening sandbox / containment / verification isolation / contracts, credentials, panel token, session ids, sudo/admin, shell, tool install, rollback, event edit/delete.

## Tests

`console-api` (read APIs, retry guard, config freshness), `console-static` (static serving, traversal, CSP/XSS source scan, root mapping), `console-logic` (dictionaries vs source, WCAG contrast of tokens, router, decision band, DAG/Gantt layout), `console-browser` (real Chrome via playwright-core: keyboard, state preservation, partial failures, XSS, dialogs, responsive, DAG, a11y, reconnect). The browser suite skips with an explicit message when no Chrome/playwright-core is found (`PLAYWRIGHT_CORE`, `CHROME_BIN`).

## Chat workspace verification

The chat workspace is exercised by `tests/chat-e2e.isolated.test.ts` through temporary SQLite and Git fixtures. The suite checks question replies, task results, `revertChatAction` confirmation through production `revertTaskCommit`, quota/auth failures, task ordering, clarification continuation, chat/task-node recovery, cancellation, untrusted user/project/attachment text, and large conversations. Production revert is exercised only against the disposable fixture; a hostile inherited `GIT_INDEX_FILE` is verified not to change an external index. Trusted Git removes inherited `GIT_*` variables; fixture commands also disable global/system Git configuration and hooks. A fake executor is used; network isolation is mandatory and no provider CLI stub may run. This does not verify real provider session/image support; see autonomous-chat plan §15 for separately authorized checks.
