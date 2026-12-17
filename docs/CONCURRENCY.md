# Multi-user concurrency

Several teammates use their own Chrome extension against one shared backend (Railway API + PostgreSQL + Google
Drive/Docs). This file describes what keeps that safe, and the production settings. Nothing here changes Monthly or
Weekly-v2 business rules.

## Guarantees and where they live

| Concern | Mechanism | Scope |
|---|---|---|
| One canonical report | Partial unique indexes: monthly `(client_id, report_year, report_month)`, weekly `(client_id, period_start, period_end)`. A duplicate create returns `409 REPORT_DRAFT_ALREADY_EXISTS` with `existingReportId`; the extension opens that report. | Database (all processes) |
| No lost updates | Every mutation is a versioned `UPDATE … WHERE version = $expected`. A stale write returns `409 REPORT_VERSION_CONFLICT` with `currentVersion`; it never overwrites. The extension re-reads the report and retries. | Database |
| Create vs Delete Client | Create takes `FOR SHARE` on the client row inside its transaction, and Delete Client holds `FOR UPDATE`. A report is never created for a client that was just deleted. | Database |
| Screenshot saves | A versioned save. Different sections: losers conflict, refresh and save again, so every section is kept. Same section: the first committed save wins and the rest conflict. Retrying the same bytes with the same proof returns the stored acknowledgement (`idempotentReplay: true`) and writes nothing. Storage keys are `reports/<id>/<type>/<uuid>.png`, written with temp-file + rename. | Database + storage |
| One generation per report | `START_GENERATION` (and the automatic `AUTO_VALIDATE` before it) is a versioned update, so exactly one request owns a generation. Other requests get `409 REPORT_GENERATION_IN_PROGRESS` (retryable) or, once it is done, the finished artifact (`idempotentReplay: true`). | Database (all processes) |
| Crashed generation | A report left `generating` longer than `REPORT_GENERATION_STALE_MS` (default 10 min) is marked `GENERATION_FAILED` by the next request, once (versioned), and can then be generated again. A late result from the dead render cannot be recorded, because the artifact save requires status `generating`. | Database |
| Delete while generating | `REPORT_DELETE_BLOCKED_GENERATING` (409), checked under `FOR UPDATE` in the delete transaction. Delete Client checks the same. | Database |
| PDF rendering | One shared Chromium. Each render gets its own context and page, closed after use. At most `PDF_RENDER_CONCURRENCY` renders run at once; the rest queue in FIFO order for up to `PDF_RENDER_QUEUE_TIMEOUT_MS`, then fail with `503 PDF_RENDER_BUSY` (retryable). A crashed browser is relaunched on the next render. | Process |
| Drive PDF / Google Doc | Delivery, Doc sync and adoption are serialized per report within a process. A request that waited behind an identical one returns that result. Across processes, after a create the same-named items are listed: the earliest (`createdTime`, then id) wins, and a request trashes only its own just-created losing copy, then writes into the winner. The final read-back requires exactly one copy. Year/month/week folders converge the same way. A file is never renamed to "(1)". | Process + Drive |
| Google API errors | 429, 500, 502, 503, 504, network errors, and 403 `rateLimitExceeded`/`userRateLimitExceeded` are retried with exponential backoff and full jitter, honouring `Retry-After` (capped at 30 s), up to `GOOGLE_API_MAX_RETRIES`. Every other 4xx fails at once. The OAuth access token is cached and shared until a minute before it expires. | Process |
| Migrations | Run on one connection under `pg_advisory_lock`, so two instances starting together never race. | Database |
| Postgres connections | One bounded pool per process, shared by every repository, with connection, idle and statement timeouts. A connection whose ROLLBACK failed is destroyed, not reused. | Process |

There is no global server lock, and each report is isolated. One client's monthly and weekly reports, and different
clients' reports, never wait for each other, except for a free render slot.

Global mutable server state: only the renderer's browser handle and slot counter, the per-report delivery locks,
Drive's per-folder locks and token cache, and the shared pool. None of them holds report or client data.
Klaviyo sessions and cookies exist only in each teammate's own browser. The backend never receives, stores or shares
them.

## Extension behaviour

- `REPORT_VERSION_CONFLICT`: re-read the canonical report, then save or generate again (bounded).
- `REPORT_GENERATION_IN_PROGRESS` / `PDF_RENDER_BUSY`: not a failure. `generateOrJoin` polls the report (every 3 s,
  up to 3 min). When it has settled, it asks for the result, which is returned without a second render.
- `REPORT_DRAFT_ALREADY_EXISTS`: offer to open the existing report.
- Any other error is shown as a failure and is not retried automatically.

## Origins (CORS)

`*` is never used. Requests without an `Origin` header (server-to-server, curl) are not subject to CORS. Note that
**the API has no user authentication**: CORS protects only against other websites in a browser, not against direct
calls. That is an existing gap and is outside this change.

- **Option B (implemented):** `EXTENSION_ORIGIN_POLICY=allow-list` with `EXTENSION_ORIGINS=chrome-extension://<id1>,chrome-extension://<id2>,…`
  accepts only those extensions. Startup fails if the list is empty.
- **Default (unchanged, backward compatible):** any `chrome-extension://` origin, plus `EXTENSION_ORIGIN(S)`. A warning
  is logged at startup.
- **Option A (recommended next step, not done):** add a fixed `"key"` to the extension manifest, so every teammate's
  unpacked install has the same extension ID. Then `EXTENSION_ORIGINS` holds that one ID. This changes the current
  installs' ID and their `chrome.storage` data, so it needs a planned rollout: re-grant host permissions and re-select
  the client.

## Observability

Every response carries `x-request-id`; a well-formed caller-supplied id is kept. With logging on, each API call logs one
structured line:
`requestId, runId (x-automatic-run-id), operation (method + route), reportId, clientId, reportType, expectedVersion, statusCode, result (ok/conflict/rejected/error), durationMs`.
Authorization, cookie and API-key headers are redacted, and bodies are never logged. Stale-generation recoveries log
`generation.stale_recovered`.

## Recommended Railway variables (not applied)

| Variable | Recommended | Default | Notes |
|---|---|---|---|
| `PG_POOL_MAX` | 10 | 10 | Per API instance. Keep `instances × PG_POOL_MAX` below the database's `max_connections` minus admin headroom. |
| `PG_CONNECTION_TIMEOUT_MS` | 10000 | 10000 | How long a request waits for a free connection before failing. |
| `PG_IDLE_TIMEOUT_MS` | 30000 | 30000 | |
| `PG_STATEMENT_TIMEOUT_MS` | 30000 | 30000 | Server-side cancel of a runaway query. |
| `PDF_RENDER_CONCURRENCY` | 2 | 2 | Each Chromium page needs roughly 150–300 MB. Raise only after checking the service's memory limit. |
| `PDF_RENDER_QUEUE_TIMEOUT_MS` | 120000 | 120000 | |
| `PDF_RENDER_TIMEOUT_MS` | 30000 | 30000 | Per render (page load). |
| `REPORT_GENERATION_STALE_MS` | 600000 | 600000 | Must stay far above the longest real render plus delivery time. |
| `GOOGLE_API_MAX_RETRIES` | 4 | 4 | Retries after the first attempt. |
| `GOOGLE_API_RETRY_BASE_MS` / `GOOGLE_API_RETRY_MAX_MS` | 500 / 8000 | 500 / 8000 | |
| `EXTENSION_ORIGIN_POLICY` | `allow-list` (once the IDs are collected) | `any-extension` | |
| `EXTENSION_ORIGINS` | every teammate's `chrome-extension://<id>` | — | Comma-separated. |

The Railway plan's CPU and memory limits could not be read from this machine (the Railway CLI is not logged in). Confirm
them before raising `PDF_RENDER_CONCURRENCY`.

## Tests

- `apps/api/src/concurrency.test.ts`: scenarios A–J, delete-while-generating, stale recovery across two processes,
  cross-process Drive convergence, Google retry policy and concurrent migrations. These run in memory, and also on real
  PostgreSQL when `TEST_DATABASE_URL` points at a database whose name contains `test`.
- `apps/api/src/concurrency.stress.test.ts`: 10/25/50 virtual users on real PostgreSQL (pool 10, renderer 2, 5 %
  injected Google 429s). Opt-in:
  `STRESS=1 TEST_DATABASE_URL=postgres://…/…test npx vitest run src/concurrency.stress.test.ts`, run from `apps/api`.
- `apps/api/src/server-hardening.test.ts`: origin policy, request id, pool settings.
- `apps/extension/src/features/final-report/generation-in-progress.test.ts`: joining another generation.
