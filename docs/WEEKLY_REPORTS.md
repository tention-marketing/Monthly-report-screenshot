# Weekly Reports

Weekly reporting is a second report type beside monthly reporting. It reuses the same clients, client setup, Klaviyo
account verification, capture adapters, hashing and validation, PDF renderer, Drive authentication and Google Doc
safety rules. Monthly behaviour is unchanged; `apps/api/src/reports/monthly-regression.test.ts` pins the monthly
fingerprint, PDF HTML, Google Doc HTML and every monthly file name to their pre-weekly values.

## Report type

`reportType` is `"monthly"` or `"weekly"`. It is stored only on weekly reports: a report without it is monthly, so every
existing monthly report parses and serializes exactly as before. PostgreSQL stores `report_type` (default `'monthly'`).

## Weekly period (backward-looking)

- The user chooses one date, **Week Ending**: the last completed day of the report. The system derives everything else:
  - `period_end = Week Ending`, `period_start = period_end − 6`
  - `comparison_end = period_start − 1`, `comparison_start = comparison_end − 6`
  - Week Ending Dec 13, 2026 → Dec 7–13, compared with Nov 30–Dec 6.
- "Today" is the client's local date in its IANA timezone, never the browser, server or developer machine. The latest
  (and default) Week Ending is yesterday there; today (still in progress) and any future date are refused. Older
  completed dates stay selectable.
- The backend re-checks independently: the stored week must be exactly seven days, its comparison the seven days
  before, and its end a completed day in the client's timezone (`REPORT_PERIOD_INCOMPLETE`, `INVALID_WEEKLY_PERIOD`,
  `REPORT_PERIOD_MISMATCH`). An optional `periodStart` must equal end − 6.
- `reportMonth` on a weekly report is only the month the week starts in (a storage bucket). It is never displayed and
  never identifies the report.
- Resolvers: `resolveWeekEnding`, `getWeeklyReportPeriodEnding`, `getMostRecentlyCompletedDay` in `@tention/report-core`.
- Column mapping: `period_start`/`period_end` hold the week; `previous_period_start`/`previous_period_end` hold the
  comparison week. No week numbers are stored.

## Identity and duplicates

- Monthly: client + month (unchanged). Weekly: client + exact start and end dates.
- PostgreSQL enforces both with partial unique indexes (migration 009) and a CHECK that a weekly row is exactly seven
  days with the previous seven days as comparison. Creating the same week again returns `REPORT_DRAFT_ALREADY_EXISTS`;
  the extension then offers the existing report.

## Captures

- The same adapters capture weekly sections: they enter Klaviyo's Custom range from the report's exact dates and require
  Klaviyo to paint that exact range before capturing. Campaigns use `startDate`/`endDate` in the listing URL.
- Every weekly capture carries `reportPeriod` (its exact week). The automatic-image route requires
  `x-expected-report-type: weekly` and the exact `x-expected-period-start`/`-end`; another week, another client, a
  monthly capture, or a proof showing another range is refused (`REPORT_PERIOD_MISMATCH`, `REPORT_CLIENT_MISMATCH`,
  `REPORT_TYPE_MISMATCH`, `REPORT_PERIOD_NOT_CONFIRMED`).
- Deliverability is Klaviyo's rolling last-30-days view and cannot be filtered to a week; it is labelled "not limited to
  <week>" in the PDF and Doc.
- Not in weekly reports: sign-up forms, welcome flow, customer split (manual / rolling / static views).

## Template

`tention-weekly-v1` (`REPORT_LAYOUT_WEEKLY_V1`). Cover: WEEKLY PERFORMANCE REPORT, client, Period, Previous Period, and
the four verified Business performance summary values. Pages: Weekly Summary; Top Flows and Comparison to Previous
Week; Campaigns and Flows; Campaign metrics; Flow metrics (+ approved wins/opportunities/next actions when supplied);
Deliverability and Subscriber Growth. Pages without content are not rendered. The monthly template stays
`tention-monthly-v1`.

## Drive

```
ROOT / Weekly / <start year> / <start> to <end> / <client> /
    <client> - Weekly Report - Dec 7-13 2026.pdf
    <client> - Weekly Report - Dec 7-13 2026          (Google Doc)
```

Monthly folders (`ROOT / <year> / <Month>`) are not touched. Weekly PDFs and Docs carry Tention's marker
(`tentionReportType: weekly`, `tentionReportPeriod: <start>..<end>`, client ID). A same-named weekly PDF or Doc is
updated in place only when that marker proves it is Tention's for this client and week; anything else is never
overwritten. The PDF download name is `<Client>-Weekly-Report-<start>-to-<end>.pdf`.

## Checks

- `npm test` (unit/integration), `npm run acceptance:weekly-pdf --workspace @tention/api [dir]` renders weekly
  (incl. a cross-year week) and monthly fixture PDFs through Chromium and rasterizes every page for blank-page QA.
