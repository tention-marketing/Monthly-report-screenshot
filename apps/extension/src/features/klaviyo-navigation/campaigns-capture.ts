import { TOP_CAMPAIGNS_LIMIT, type ReportPeriod } from "@tention/report-schema";
import type { PeriodEntryApi } from "./injected/period-entry-contract.js";

export const TOP_CAMPAIGN_ROW_COUNT = TOP_CAMPAIGNS_LIMIT;
export type CampaignsFailureCode =
  | "CAMPAIGNS_ROUTE_REQUIRED" | "CAMPAIGNS_PAGE_NOT_READY" | "CAMPAIGNS_ACCOUNT_UNPROVEN"
  | "CAMPAIGNS_DATE_CONTROL_NOT_FOUND" | "REPORT_PERIOD_NOT_CONFIRMED" | "CAMPAIGNS_METRIC_UNPROVEN"
  | "TOP_CAMPAIGNS_NO_DATA" | "TOP_CAMPAIGNS_ROWS_UNREADABLE" | "TOP_CAMPAIGNS_INCOMPLETE_RESULT_SET" | "TOP_CAMPAIGNS_UNSTABLE"
  | "TOP_CAMPAIGNS_ROWS_NOT_VISIBLE" | "TARGET_NOT_VISIBLE" | "TARGET_LAYOUT_NOT_STABLE" | "KLAVIYO_PAGE_ADAPTER_ERROR"
  | "TOP_CAMPAIGNS_STATUS_FILTER_NOT_FOUND" | "TOP_CAMPAIGNS_STATUS_MENU_NOT_OPENED" | "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED" | "TOP_CAMPAIGNS_SORT_UNPROVEN" | "TOP_CAMPAIGNS_NON_SENT_ROW_IN_VIEW";

export interface CampaignRow {
  name: string; type: string | null; status: "Sent" | string; sendDate: string | null;
  openRate: string | null; clickRate: string | null; placedOrderValue: number | null; domOrder: number;
}
/**
 * Worst-case time the injected Campaigns adapter may take: the sum of its per-stage budgets (page 30 s, period 55 s,
 * table 25 s, status 35 s, month+status reconcile 45 s, ranking 35 s). A healthy page uses a few seconds per stage;
 * only a page that never becomes ready uses them all. The executeScript and runner limits are derived from it, so an
 * outer timeout never cuts a stage short (a test keeps this equal to the in-page STAGE_BUDGET_MS sum).
 */
export const CAMPAIGNS_ADAPTER_BUDGET_MS = 225_000;
export interface CampaignTargetBounds { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number; availableRowCount: number; includedRowCount: number; periodProof?: Record<string, unknown>; ranking?: Record<string, unknown>; visibleControls?: Array<Record<string, string | boolean | null>>; stageTimingsMs?: Record<string, number> }
export interface CampaignsCaptureRequest { clientName: string; clientTimezone: string; conversionMetric: string; desiredCount: number; period: Pick<ReportPeriod, "startDate" | "endDate">; }
export interface CampaignsEvidence { accountIdentity: string; clientTimezone: string; visibleMetricLabel: string; rankingMethod: "klaviyo-native-sort" | "complete-result-set"; eligibleRowCount: number; includedRowCount: number; rows: Array<Omit<CampaignRow, "domOrder" | "placedOrderValue"> & { status: "Sent"; placedOrderValue: number }>; }
export type CampaignsAdapterResult =
  | { ok: true; sourceUrl: string; targetRect: CampaignTargetBounds; observedPeriod: { startDate: string; endDate: string }; evidence: CampaignsEvidence }
  | { ok: false; code: CampaignsFailureCode; message: string; diagnostics?: Record<string, unknown> };

/**
 * A Placed Order cell's monetary value. Klaviyo can render subtext in the same cell ("$1,293.77 19 recipients"), so
 * the first CURRENCY-MARKED token is the value (symbol or ISO code, before or after the digits); a bare number counts
 * only when it is the whole cell. "—", "", "n/a" are no value (null, never 0); "$0.00" is a confirmed zero. Grouping
 * and decimal separators are read from their positions ("1,293.77", "1.293,77"). The displayed token is kept for
 * evidence; only `amount` is compared.
 */
export function parseCampaignMoney(value: string | null | undefined): { display: string; amount: number } | null {
  const moneyText = (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!moneyText || /^(?:—|–|-|n\/?a|null)$/i.test(moneyText)) return null;
  const number = "\\(?-?(?:\\d{1,3}(?:[,.]\\d{3}(?!\\d))+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)\\)?";
  const symbol = "(?:[A-Z]{1,3}\\$|[$€£¥₹₩₺₽]|kr\\.?|zł|CHF)";
  const marked = moneyText.match(new RegExp(`(?:[A-Z]{3}\\s?)?${symbol}\\s?${number}|${number}\\s?(?:${symbol}|[A-Z]{3}\\b)|[A-Z]{3}\\s?${number}`));
  const token = marked ? marked[0] : (moneyText.match(new RegExp(`^${number}$`)) ?? [null])[0];
  if (!token) return null;
  const digits = token.replace(/[^\d,.-]/g, "").replace(/^[.,]+|[.,]+$/g, "");
  const lastComma = digits.lastIndexOf(","); const lastDot = digits.lastIndexOf(".");
  const decimalComma = lastComma > lastDot && (lastDot >= 0 || /,\d{1,2}$/.test(digits));
  const normalized = decimalComma ? `${digits.slice(0, lastComma).replace(/[.,]/g, "")}.${digits.slice(lastComma + 1)}`
    : (digits.match(/\./g) ?? []).length > 1 ? digits.replace(/[.,]/g, "") : digits.replace(/,/g, "");
  const amount = Number(normalized);
  return Number.isFinite(amount) ? { display: token.trim(), amount } : null;
}
/** Pure, locale-tolerant numeric parser used by both DOM adapter and tests. */
export function parseCampaignRevenue(value: string | null | undefined): number | null { const money = parseCampaignMoney(value); return money ? money.amount : null; }

/**
 * Resolves a campaign's channel from the Type cell's visible text and semantic metadata (aria-label, title,
 * SVG title, test id, alt). Exactly one proven channel yields "Email" or "SMS"; none or a conflict yields null.
 */
export function campaignChannel(labels: ReadonlyArray<string | null | undefined>): "Email" | "SMS" | null {
  const channels = new Set(labels.map((label) => (label ?? "").replace(/\s+/g, " ").trim()).filter(Boolean)
    .flatMap((label) => [...(/\b(?:sms|mms)|\btext[\s_-]?message/i.test(label) ? ["SMS" as const] : []), ...(/\be-?mail|\benvelope/i.test(label) ? ["Email" as const] : [])]));
  return channels.size === 1 ? [...channels][0]! : null;
}

export type CampaignStatusClass = "SENT" | "PARTIALLY_SENT" | "DRAFT" | "SCHEDULED" | "CANCELLED" | "SENDING" | "PAUSED" | "OTHER" | "UNKNOWN";
/**
 * Klaviyo's campaign Status cell, classified by meaning rather than exact text. Email campaigns read "Sent"; SMS
 * campaigns read "N of M sent" (live, 2026-12-07: "1 of 1 sent"), which is fully SENT only when N equals M.
 * "1 of 2 sent" / "0 of 1 sent" are PARTIALLY_SENT; Draft, Scheduled, Cancelled, Sending, Paused and any text not
 * recognised are never SENT. Case, whitespace and a repeated screen-reader label are tolerated; "includes sent" is not.
 */
export function classifyCampaignStatus(raw: string | null | undefined): CampaignStatusClass {
  const statusText = (raw ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
  // Screen-reader text can repeat the visible label inside the same cell ("Sent Sent", "1 of 1 sent 1 of 1 sent").
  const repeated = statusText.match(/^(.+?) ?\1$/);
  const value = repeated ? repeated[1]!.trim() : statusText;
  if (!value) return "UNKNOWN";
  if (value === "sent") return "SENT";
  // SMS (and other multi-message) campaigns read "N of M sent": fully sent only when every message was sent.
  const counted = value.match(/^(\d+) of (\d+) sent$/);
  if (counted) { const done = Number(counted[1]); const total = Number(counted[2]); return total > 0 && done === total ? "SENT" : done < total ? "PARTIALLY_SENT" : "UNKNOWN"; }
  if (value === "draft") return "DRAFT";
  if (value === "scheduled") return "SCHEDULED";
  if (/^cancell?ed$/.test(value)) return "CANCELLED";
  if (/^(?:sending|preparing to send|adding recipients|smart sending)$/.test(value)) return "SENDING";
  if (value === "paused") return "PAUSED";
  return "OTHER";
}

export function rankEligibleCampaigns(rows: readonly CampaignRow[], desiredCount = TOP_CAMPAIGN_ROW_COUNT): CampaignRow[] {
  return rows.filter((row) => classifyCampaignStatus(row.status) === "SENT" && row.placedOrderValue !== null)
    .sort((a, b) => b.placedOrderValue! - a.placedOrderValue! || compareDescDate(a.sendDate, b.sendDate) || a.domOrder - b.domOrder)
    .slice(0, Math.max(1, desiredCount));
}

/** Formats a calendar date for the date picker variant currently on screen. */
export function formatCampaignDateInput(iso: string, input: Pick<HTMLInputElement, "type" | "value" | "placeholder">): string {
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return iso;
  const sample = `${input.value} ${input.placeholder}`;
  if (input.type === "date" || /\d{4}-\d{2}-\d{2}/.test(sample)) return iso;
  if (/\d{1,2}\/\d{1,2}\/\d{2,4}|mm\/dd\/yyyy/i.test(sample)) return `${month}/${day}/${year}`;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${iso}T00:00:00.000Z`));
}

/** The Campaigns URL is an independently observable, exact month proof. */
export function campaignPeriodMatchesUrl(value: string, period: Pick<ReportPeriod, "startDate" | "endDate">): boolean {
  try {
    const url = new URL(value);
    return url.searchParams.get("startDate") === period.startDate && url.searchParams.get("endDate") === period.endDate;
  } catch { return false; }
}

export function parseCampaignPeriodText(value: string | null | undefined): { startDate: string; endDate: string } | null {
  // One contiguous range only, with month and year inherited from whichever side shows them:
  // "August 1 – 31, 2026", "Aug 1 – Aug 31, 2026", "Aug 1, 2026 – Aug 31, 2026", "08/01/2026 – 08/31/2026".
  const text = (value ?? "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const monthName = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
  const day = "(\\d{1,2})(?:st|nd|rd|th)?";
  const dash = "\\s*(?:[–—-]|to)\\s*";
  const iso = (year: number, month: number, dayOfMonth: number) => {
    const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === dayOfMonth ? date.toISOString().slice(0, 10) : null;
  };
  const month = (name: string) => months.indexOf(name.slice(0, 3)) + 1;
  const range = (start: string | null, end: string | null) => start && end && start <= end ? { startDate: start, endDate: end } : null;
  const match = (pattern: string) => text.match(new RegExp(`(?:^|[^\\w/])${pattern}(?![\\w/])`));
  const both = match(`${monthName} ${day},? (\\d{4})${dash}${monthName} ${day},? (\\d{4})`);
  if (both) return range(iso(Number(both[3]), month(both[1]!), Number(both[2])), iso(Number(both[6]), month(both[4]!), Number(both[5])));
  const sharedYear = match(`${monthName} ${day}${dash}${monthName} ${day},? (\\d{4})`);
  if (sharedYear) return range(iso(Number(sharedYear[5]), month(sharedYear[1]!), Number(sharedYear[2])), iso(Number(sharedYear[5]), month(sharedYear[3]!), Number(sharedYear[4])));
  const sharedMonth = match(`${monthName} ${day}${dash}${day},? (\\d{4})`);
  if (sharedMonth) return range(iso(Number(sharedMonth[4]), month(sharedMonth[1]!), Number(sharedMonth[2])), iso(Number(sharedMonth[4]), month(sharedMonth[1]!), Number(sharedMonth[3])));
  const numeric = match(`(\\d{1,2})/(\\d{1,2})/(\\d{4})${dash}(\\d{1,2})/(\\d{1,2})/(\\d{4})`);
  if (numeric) return range(iso(Number(numeric[3]), Number(numeric[1]), Number(numeric[2])), iso(Number(numeric[6]), Number(numeric[4]), Number(numeric[5])));
  const isoRange = match(`(\\d{4})-(\\d{2})-(\\d{2})${dash}(\\d{4})-(\\d{2})-(\\d{2})`);
  if (isoRange) return range(iso(Number(isoRange[1]), Number(isoRange[2]), Number(isoRange[3])), iso(Number(isoRange[4]), Number(isoRange[5]), Number(isoRange[6])));
  return null;
}
export function visibleCampaignPeriodText(values: readonly string[], period: Pick<ReportPeriod, "startDate" | "endDate">): boolean {
  return values.some((value) => { const parsed = parseCampaignPeriodText(value); return parsed !== null && parsed.startDate === period.startDate && parsed.endDate === period.endDate; });
}
function compareDescDate(left: string | null, right: string | null): number {
  const l = left ? Date.parse(left) : Number.NEGATIVE_INFINITY; const r = right ? Date.parse(right) : Number.NEGATIVE_INFINITY;
  return r - l;
}

/**
 * Injected only into the toolbar-authorized Campaigns listing. It uses no
 * account names, campaign names, IDs, or client-specific DOM selectors.
 * Filter/sort clicks are temporary UI state only; it never opens row links.
 */
export async function prepareCampaignsCaptureDocument(request: CampaignsCaptureRequest): Promise<CampaignsAdapterResult> {
  // Chrome reports an exception that escapes an injected function as a bare `null` result (run 8fdc5fcc), and a
  // DOM object or cycle in the result cannot cross back to the extension. Every exit is therefore plain JSON, and
  // any exception — including one raised while building failure diagnostics — becomes a typed, serializable failure.
  try {
    const result = await (async (): Promise<CampaignsAdapterResult> => {
      // Chrome's executeScript({ func }) serializes only this function's source, so
      // nothing at module scope exists in the page. These are verbatim copies of the
      // exported, unit-tested helpers; campaigns-capture.dom.test.ts runs this
      // function serialized to keep both in step.
      function parseCampaignMoney(value: string | null | undefined): { display: string; amount: number } | null {
        const moneyText = (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
        if (!moneyText || /^(?:—|–|-|n\/?a|null)$/i.test(moneyText)) return null;
        const number = "\\(?-?(?:\\d{1,3}(?:[,.]\\d{3}(?!\\d))+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)\\)?";
        const symbol = "(?:[A-Z]{1,3}\\$|[$€£¥₹₩₺₽]|kr\\.?|zł|CHF)";
        const marked = moneyText.match(new RegExp(`(?:[A-Z]{3}\\s?)?${symbol}\\s?${number}|${number}\\s?(?:${symbol}|[A-Z]{3}\\b)|[A-Z]{3}\\s?${number}`));
        const token = marked ? marked[0] : (moneyText.match(new RegExp(`^${number}$`)) ?? [null])[0];
        if (!token) return null;
        const digits = token.replace(/[^\d,.-]/g, "").replace(/^[.,]+|[.,]+$/g, "");
        const lastComma = digits.lastIndexOf(","); const lastDot = digits.lastIndexOf(".");
        const decimalComma = lastComma > lastDot && (lastDot >= 0 || /,\d{1,2}$/.test(digits));
        const normalized = decimalComma ? `${digits.slice(0, lastComma).replace(/[.,]/g, "")}.${digits.slice(lastComma + 1)}`
          : (digits.match(/\./g) ?? []).length > 1 ? digits.replace(/[.,]/g, "") : digits.replace(/,/g, "");
        const amount = Number(normalized);
        return Number.isFinite(amount) ? { display: token.trim(), amount } : null;
      }
      function parseCampaignRevenue(value: string | null | undefined): number | null { const money = parseCampaignMoney(value); return money ? money.amount : null; }
      function campaignChannel(labels: ReadonlyArray<string | null | undefined>): "Email" | "SMS" | null {
        const channels = new Set(labels.map((label) => (label ?? "").replace(/\s+/g, " ").trim()).filter(Boolean)
          .flatMap((label) => [...(/\b(?:sms|mms)|\btext[\s_-]?message/i.test(label) ? ["SMS" as const] : []), ...(/\be-?mail|\benvelope/i.test(label) ? ["Email" as const] : [])]));
        return channels.size === 1 ? [...channels][0]! : null;
      }
      function classifyCampaignStatus(raw: string | null | undefined): CampaignStatusClass {
        const statusText = (raw ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
        // Screen-reader text can repeat the visible label inside the same cell ("Sent Sent", "1 of 1 sent 1 of 1 sent").
        const repeated = statusText.match(/^(.+?) ?\1$/);
        const value = repeated ? repeated[1]!.trim() : statusText;
        if (!value) return "UNKNOWN";
        if (value === "sent") return "SENT";
        // SMS (and other multi-message) campaigns read "N of M sent": fully sent only when every message was sent.
        const counted = value.match(/^(\d+) of (\d+) sent$/);
        if (counted) { const done = Number(counted[1]); const total = Number(counted[2]); return total > 0 && done === total ? "SENT" : done < total ? "PARTIALLY_SENT" : "UNKNOWN"; }
        if (value === "draft") return "DRAFT";
        if (value === "scheduled") return "SCHEDULED";
        if (/^cancell?ed$/.test(value)) return "CANCELLED";
        if (/^(?:sending|preparing to send|adding recipients|smart sending)$/.test(value)) return "SENDING";
        if (value === "paused") return "PAUSED";
        return "OTHER";
      }
      function rankEligibleCampaigns(rows: readonly CampaignRow[], desiredCount: number): CampaignRow[] {
        return rows.filter((row) => classifyCampaignStatus(row.status) === "SENT" && row.placedOrderValue !== null)
          .sort((a, b) => b.placedOrderValue! - a.placedOrderValue! || compareDescDate(a.sendDate, b.sendDate) || a.domOrder - b.domOrder)
          .slice(0, Math.max(1, desiredCount));
      }
      function formatCampaignDateInput(iso: string, input: Pick<HTMLInputElement, "type" | "value" | "placeholder">): string {
        const [year, month, day] = iso.split("-");
        if (!year || !month || !day) return iso;
        const sample = `${input.value} ${input.placeholder}`;
        if (input.type === "date" || /\d{4}-\d{2}-\d{2}/.test(sample)) return iso;
        if (/\d{1,2}\/\d{1,2}\/\d{2,4}|mm\/dd\/yyyy/i.test(sample)) return `${month}/${day}/${year}`;
        return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${iso}T00:00:00.000Z`));
      }
      function campaignPeriodMatchesUrl(value: string, period: Pick<ReportPeriod, "startDate" | "endDate">): boolean {
        try {
          const url = new URL(value);
          return url.searchParams.get("startDate") === period.startDate && url.searchParams.get("endDate") === period.endDate;
        } catch { return false; }
      }
      function parseCampaignPeriodText(value: string | null | undefined): { startDate: string; endDate: string } | null {
        // One contiguous range only, with month and year inherited from whichever side shows them:
        // "August 1 – 31, 2026", "Aug 1 – Aug 31, 2026", "Aug 1, 2026 – Aug 31, 2026", "08/01/2026 – 08/31/2026".
        const text = (value ?? "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
        const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        const monthName = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
        const day = "(\\d{1,2})(?:st|nd|rd|th)?";
        const dash = "\\s*(?:[–—-]|to)\\s*";
        const iso = (year: number, month: number, dayOfMonth: number) => {
          const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
          return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === dayOfMonth ? date.toISOString().slice(0, 10) : null;
        };
        const month = (name: string) => months.indexOf(name.slice(0, 3)) + 1;
        const range = (start: string | null, end: string | null) => start && end && start <= end ? { startDate: start, endDate: end } : null;
        const match = (pattern: string) => text.match(new RegExp(`(?:^|[^\\w/])${pattern}(?![\\w/])`));
        const both = match(`${monthName} ${day},? (\\d{4})${dash}${monthName} ${day},? (\\d{4})`);
        if (both) return range(iso(Number(both[3]), month(both[1]!), Number(both[2])), iso(Number(both[6]), month(both[4]!), Number(both[5])));
        const sharedYear = match(`${monthName} ${day}${dash}${monthName} ${day},? (\\d{4})`);
        if (sharedYear) return range(iso(Number(sharedYear[5]), month(sharedYear[1]!), Number(sharedYear[2])), iso(Number(sharedYear[5]), month(sharedYear[3]!), Number(sharedYear[4])));
        const sharedMonth = match(`${monthName} ${day}${dash}${day},? (\\d{4})`);
        if (sharedMonth) return range(iso(Number(sharedMonth[4]), month(sharedMonth[1]!), Number(sharedMonth[2])), iso(Number(sharedMonth[4]), month(sharedMonth[1]!), Number(sharedMonth[3])));
        const numeric = match(`(\\d{1,2})/(\\d{1,2})/(\\d{4})${dash}(\\d{1,2})/(\\d{1,2})/(\\d{4})`);
        if (numeric) return range(iso(Number(numeric[3]), Number(numeric[1]), Number(numeric[2])), iso(Number(numeric[6]), Number(numeric[4]), Number(numeric[5])));
        const isoRange = match(`(\\d{4})-(\\d{2})-(\\d{2})${dash}(\\d{4})-(\\d{2})-(\\d{2})`);
        if (isoRange) return range(iso(Number(isoRange[1]), Number(isoRange[2]), Number(isoRange[3])), iso(Number(isoRange[4]), Number(isoRange[5]), Number(isoRange[6])));
        return null;
      }
      function visibleCampaignPeriodText(values: readonly string[], period: Pick<ReportPeriod, "startDate" | "endDate">): boolean {
        return values.some((value) => { const parsed = parseCampaignPeriodText(value); return parsed !== null && parsed.startDate === period.startDate && parsed.endDate === period.endDate; });
      }
      function compareDescDate(left: string | null, right: string | null): number {
        const l = left ? Date.parse(left) : Number.NEGATIVE_INFINITY; const r = right ? Date.parse(right) : Number.NEGATIVE_INFINITY;
        return r - l;
      }
      function scoreHeaders(headers: readonly string[]): number { return headers.reduce((score, header) => score + (/campaign|status|type|send|open rate|click rate|placed order/i.test(header) ? 1 : 0), 0); }
      function rowFingerprint(row: CampaignRow): string { return `${row.name}\u0000${row.type}\u0000${row.status}\u0000${row.sendDate}\u0000${row.placedOrderValue}`; }
      // Chrome runs no animation frames in a hidden or background tab; a frame wait must never hang there.
      function nextFrames(): Promise<void> { return new Promise((resolve) => { const fallback = window.setTimeout(resolve, 150); requestAnimationFrame(() => requestAnimationFrame(() => { window.clearTimeout(fallback); resolve(); })); }); }
      function placeYearlessSendDay(value: string | null | undefined, period: Pick<ReportPeriod, "startDate" | "endDate">): { outcome: "placed"; day: string } | { outcome: "outside-period" | "ambiguous" | "not-yearless" } {
        const dayText = (value ?? "").replace(/\s+/g, " ").trim();
        const monthNames = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
        const found = dayText.match(new RegExp(`^(?:[a-z]+,?\\s+)?(${monthNames})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!,?\\s*\\d{4})`, "i"));
        if (!found || /\b\d{4}\b/.test(dayText)) return { outcome: "not-yearless" };
        const month = monthNames.split("|").indexOf(found[1]!.toLowerCase()) + 1; const dayOfMonth = Number(found[2]);
        const years: number[] = [];
        for (let year = Number(period.startDate.slice(0, 4)); year <= Number(period.endDate.slice(0, 4)); year += 1) years.push(year);
        const inside = years.map((year) => { const date = new Date(Date.UTC(year, month - 1, dayOfMonth)); return date.getUTCMonth() === month - 1 && date.getUTCDate() === dayOfMonth ? date.toISOString().slice(0, 10) : null; })
          .filter((day): day is string => day !== null && day >= period.startDate && day <= period.endDate);
        return inside.length === 1 ? { outcome: "placed", day: inside[0]! } : inside.length > 1 ? { outcome: "ambiguous" } : { outcome: "outside-period" };
      }
      function campaignSendDay(value: string | null, timeZone: string, period?: Pick<ReportPeriod, "startDate" | "endDate">): string | null {
        const text = (value ?? "").replace(/\s+/g, " ").trim();
        if (!text) return null;
        const calendarDay = (year: number, month: number, day: number): string | null => {
          const date = new Date(Date.UTC(year, month - 1, day));
          return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
        };
        if (/\b\d{4}\b/.test(text) && /\dZ\b|\b(?:UTC|GMT|[ECMP][SD]T)\b|[+-]\d{2}:?\d{2}$/.test(text)) {
          const instant = Date.parse(text);
          if (!Number.isFinite(instant)) return null;
          try {
            const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
            const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
            return calendarDay(part("year"), part("month"), part("day"));
          } catch { return null; }
        }
        const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
        if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
        const months = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
        const monthFirst = text.match(new RegExp(`\\b(${months})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "i"));
        const dayFirst = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})[a-z]*\\.?,?\\s+(\\d{4})\\b`, "i"));
        const named = monthFirst ? { month: monthFirst[1]!, day: monthFirst[2]!, year: monthFirst[3]! } : dayFirst ? { month: dayFirst[2]!, day: dayFirst[1]!, year: dayFirst[3]! } : null;
        if (named) return calendarDay(Number(named.year), months.split("|").indexOf(named.month.toLowerCase()) + 1, Number(named.day));
        // Year-less dates: placed only by the report period (see placeYearlessSendDay).
        if (period) { const placed = placeYearlessSendDay(text, period); if (placed.outcome === "placed") return placed.day; }
        const numeric = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
        return numeric ? calendarDay(Number(numeric[3]), Number(numeric[1]), Number(numeric[2])) : null;
      }
      function isDateInRange(value: string | null, period: Pick<ReportPeriod, "startDate" | "endDate">, timeZone: string): boolean { const day = campaignSendDay(value, timeZone, period); return day !== null && day >= period.startDate && day <= period.endDate; }
      const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
      const key = (value: string | null | undefined) => normalize(value).toLocaleLowerCase();
      // Klaviyo renders table rows as `display: contents`; such an element has no box of its own, so it is
      // measured as the union of its children's boxes (for visibility and for crop geometry alike).
      const boxOf = (element: Element): { left: number; top: number; right: number; bottom: number; width: number; height: number } => {
        const rect = element.getBoundingClientRect();
        if ((rect.width > 0 && rect.height > 0) || getComputedStyle(element).display !== "contents") return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
        const boxes = Array.from(element.children).map(boxOf).filter((box) => box.width > 0 && box.height > 0);
        if (!boxes.length) return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: 0, height: 0 };
        const left = Math.min(...boxes.map((box) => box.left)); const top = Math.min(...boxes.map((box) => box.top));
        const right = Math.max(...boxes.map((box) => box.right)); const bottom = Math.max(...boxes.map((box) => box.bottom));
        return { left, top, right, bottom, width: right - left, height: bottom - top };
      };
      const visible = (node: Element) => { const rect = boxOf(node); const style = getComputedStyle(node); return rect.width > 1 && rect.height > 1 && style.display !== "none" && style.visibility !== "hidden" && !node.closest("[hidden],[aria-hidden=true]"); };
      const text = (node: Element) => normalize((node as HTMLElement).innerText || node.textContent || "");
      const label = (node: Element) => normalize([node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("data-testid"), text(node)].filter(Boolean).join(" "));
      // Once the period stage starts, every failure carries what was observed on the date filter and how it parsed.
      let periodEvidence: Record<string, unknown> | null = null;
      // Every failure carries one structured Top Campaigns readiness snapshot (no auth data, no full URLs with tokens).
      let readinessSnapshot: () => Record<string, unknown> = () => ({});
      let failureReason: string | null = null;
      const failure = (code: CampaignsFailureCode, message: string, diagnostics: Record<string, unknown> = {}): CampaignsAdapterResult => {
        let topCampaigns: Record<string, unknown>;
        try { topCampaigns = { ...readinessSnapshot(), finalFailureReason: failureReason ?? code }; } catch { topCampaigns = { finalFailureReason: failureReason ?? code }; }
        return { ok: false, code, message, diagnostics: { sourceUrl: `${location.origin}${location.pathname}`, ...(periodEvidence ? { periodProof: { ...periodEvidence } } : {}), ...diagnostics, topCampaigns } };
      };
      const path = location.pathname.replace(/\/$/, "");
      if (path !== "/omnicampaigns") return failure("CAMPAIGNS_ROUTE_REQUIRED", "Top Campaigns must be captured from the Klaviyo Campaigns listing.");
      const controls = () => Array.from(document.querySelectorAll("button,[role=button],[role=combobox],input,select")).filter(visible);
      const controlBy = (matcher: RegExp) => controls().filter((node) => matcher.test(label(node)));
      // Klaviyo is a React app: every readiness condition below is polled until it
      // holds or its bounded deadline passes, never assumed from a single read.
      // Each stage has its OWN bounded budget. One shared 55 s budget let a slow page/period/table stage leave the
      // Status = Sent check (the last stage) with seconds or nothing to observe Klaviyo's re-render, so a filter
      // that was being applied correctly failed as TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED on slower accounts.
      const STAGE_BUDGET_MS = { page: 30_000, period: 55_000, table: 25_000, status: 35_000, reconcile: 45_000, ranking: 35_000 } as const;
      const adapterStartedAt = Date.now();
      const stageTimings: Record<string, number> = {};
      let stageName: keyof typeof STAGE_BUDGET_MS = "page"; let stageStartedAt = adapterStartedAt;
      let overallDeadline = adapterStartedAt + STAGE_BUDGET_MS.page;
      const snapshotBase = () => ({ client: request.clientName, requestedMonth: `${request.period.startDate} – ${request.period.endDate}`, requestedStatus: "Sent", pageUrl: `${location.origin}${location.pathname}`,
        attemptDurationMs: Date.now() - adapterStartedAt, stage: stageName, stageBudgetsMs: STAGE_BUDGET_MS,
        stageTimings: { ...stageTimings, [`${stageName}Ms`]: (stageTimings[`${stageName}Ms`] ?? 0) + Date.now() - stageStartedAt } });
      readinessSnapshot = snapshotBase;
      const beginStage = (name: keyof typeof STAGE_BUDGET_MS) => { stageTimings[`${stageName}Ms`] = (stageTimings[`${stageName}Ms`] ?? 0) + Date.now() - stageStartedAt; stageName = name; stageStartedAt = Date.now(); overallDeadline = stageStartedAt + STAGE_BUDGET_MS[name]; };
      const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
      const loading = () => Array.from(document.querySelectorAll("[aria-busy=true],[role=progressbar],[data-loading=true]")).some(visible);
      async function waitUntil<T>(probe: () => T | null | undefined | false, timeoutMs: number): Promise<T | null> {
        const deadline = Math.min(Date.now() + timeoutMs, overallDeadline);
        for (;;) {
          const value = probe();
          if (value) return value;
          if (Date.now() >= deadline) return null;
          await pause(300);
        }
      }
      const headings = () => Array.from(document.querySelectorAll("h1,h2,h3,[role=heading]")).filter(visible).map(text);
      readinessSnapshot = () => ({ ...snapshotBase(), pageIdentity: headings().find((value) => /^campaigns?$/i.test(value)) ?? null, loadingState: loading() });
      const readinessDiagnostics = () => ({ title: document.title, headings: headings().slice(0, 8).map((value) => value.slice(0, 60)), tables: document.querySelectorAll("table,[role=grid],[role=table]").length, loading: loading() });
      const pageHeading = await waitUntil(() => headings().some((value) => /^campaigns?$/i.test(value)), 25_000);
      if (!pageHeading) return failure("CAMPAIGNS_PAGE_NOT_READY", "The authorized page did not render the Campaigns listing within 25 seconds.", readinessDiagnostics());

      // Account context must be explicit and must match the selected report client.
      const expectedAccount = key(request.clientName);
      const accountLabels = () => Array.from(document.querySelectorAll("header button,header [role=button],nav button,nav [role=button],[aria-label*=account i],[aria-label*=workspace i],[aria-label*=organization i]")).filter(visible).map(label);
      const accountIdentity = await waitUntil(() => accountLabels().find((value) => key(value).includes(expectedAccount)), 10_000);
      if (!accountIdentity) return failure("CAMPAIGNS_ACCOUNT_UNPROVEN", "Klaviyo account identity could not be proven for the selected report client.", { expectedClient: request.clientName, accountCandidates: accountLabels().slice(0, 10) });

      // Klaviyo's Campaigns picker has used both labelled inputs and two compact
      // date fields in a dialog. Resolve the controls from visible semantics rather
      // than from a provider-specific id or a report/client-specific selector.
      // The period is proven only by the table's own date filter: the short control whose visible text is a
      // date value (a range or a rolling preset such as "Last 30 days") nearest the campaigns table. Prose
      // controls that merely mention a period (suggestion cards) and other cards' pickers never qualify.
      const rollingRange = /^(?:last \d+ (?:days?|weeks?|months?)|(?:this|last) (?:week|month|quarter|year)|all time|today|yesterday|custom(?: range)?)$/i;
      const campaignsTable = () => Array.from(document.querySelectorAll("table,[role=grid],[role=table]")).find(visible) ?? null;
      const depth = (node: Element | null) => { let count = 0; for (let current = node; current; current = current.parentElement) count += 1; return count; };
      const sharedDepth = (node: Element, other: Element) => { const chain = new Set<Element>(); for (let current: Element | null = node; current; current = current.parentElement) chain.add(current); for (let current: Element | null = other; current; current = current.parentElement) if (chain.has(current)) return depth(current); return 0; };
      // A filter labelled "Date range" itself, or by a sibling control within its own small container (e.g. "Clear Date range filter").
      const labelledDateRange = (node: Element) => { let scope: Element | null = node; for (let level = 0; level < 3 && scope; level += 1, scope = scope.parentElement) { if (Array.from(scope.querySelectorAll("button,[role=button]")).length > 4) break; if (/date\s*range/i.test(label(scope)) || Array.from(scope.querySelectorAll("button,[role=button]")).some((other) => /date\s*range/i.test(label(other)))) return true; } return false; };
      const dateFilterCandidates = () => { const table = campaignsTable(); return controls().map((node) => ({ node, value: text(node) })).filter(({ value }) => value.length <= 48 && (rollingRange.test(value) || parseCampaignPeriodText(value) !== null)).map((candidate) => ({ ...candidate, proximity: (table ? sharedDepth(candidate.node, table) : 0) + (labelledDateRange(candidate.node) ? 0.5 : 0) })).sort((a, b) => b.proximity - a.proximity); };
      const dateFilter = () => { const [first, second] = dateFilterCandidates(); return first && (!second || second.proximity < first.proximity) ? first.node : null; };
      // Every check re-queries the live filter: React replaces the control after Apply, so no Element is reused.
      const periodProof = { expectedStart: request.period.startDate, expectedEnd: request.period.endDate, visiblePeriodText: null as string | null, parsedStart: null as string | null, parsedEnd: null as string | null, periodControlRequeried: false, periodMatch: false };
      const provenPeriod = () => {
        const filter = dateFilter();
        const visiblePeriodText = filter ? text(filter).slice(0, 120) : null;
        const parsed = parseCampaignPeriodText(visiblePeriodText);
        Object.assign(periodProof, { visiblePeriodText, parsedStart: parsed?.startDate ?? null, parsedEnd: parsed?.endDate ?? null, periodControlRequeried: true, periodMatch: parsed?.startDate === request.period.startDate && parsed?.endDate === request.period.endDate });
        return periodProof.periodMatch && !loading() ? visiblePeriodText : null;
      };
      periodEvidence = periodProof;
      let periodControl: Element | null = null;
      // Opening the listing with the report period in its startDate/endDate query usually suffices; Klaviyo must still render it on the filter.
      beginStage("period");
      const urlCarriesPeriod = campaignPeriodMatchesUrl(location.href, request.period);
      // The URL month can take a moment to reach the filter, but once the filter has stably shown another range for
      // 6 s with nothing loading, that is the account's saved state: apply the month instead of waiting longer.
      let lastShownRange: string | null = null; let shownSince = Date.now();
      const SAVED_RANGE_SHOWN = "\u0000saved-range-shown";
      const urlWait = await waitUntil(() => {
        const proven = provenPeriod();
        if (proven) return proven;
        const shown = periodProof.visiblePeriodText;
        if (shown !== lastShownRange || loading()) { lastShownRange = shown; shownSince = Date.now(); }
        return shown && Date.now() - shownSince >= 6_000 ? SAVED_RANGE_SHOWN : null;
      }, urlCarriesPeriod ? 15_000 : 3_000);
      const periodFromUrl = urlWait === SAVED_RANGE_SHOWN ? null : urlWait;
      let monthApplyAttempts = 0;
      const pageSnapshot = readinessSnapshot;
      readinessSnapshot = () => { const filter = dateFilter(); return { ...pageSnapshot(), observedMonth: filter ? text(filter).slice(0, 80) : null, monthApplyAttempts }; };
      /**
       * Sets the exact report month through Klaviyo's own date control (a saved account may open on another month,
       * "Last 30 days", or a range kept from another report). Returns a typed failure, or null once the live filter
       * — re-queried, never a stale node — visibly shows the exact month.
       */
      async function applyPeriod(): Promise<CampaignsAdapterResult | null> {
        monthApplyAttempts += 1;
        const visibleControlLabels = () => controls().map(label).filter(Boolean).slice(0, 40).map((value) => value.slice(0, 60));
        const rowSignature = () => { const table = document.querySelector("table,[role=grid],[role=table]"); return table ? Array.from(table.querySelectorAll("tbody tr,[role=row]")).slice(0, 6).map(text).join("|").slice(0, 600) : ""; };
        const popovers = () => Array.from(document.querySelectorAll("[role=dialog],[role=listbox],[role=menu],[role=tooltip],[data-popper-placement],[aria-modal=true]")).filter(visible);
        const longDate = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }).format(new Date(`${iso}T00:00:00.000Z`));
        const monthYear = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${iso}T00:00:00.000Z`));
        const date: Record<string, unknown> = { urlCarriesPeriod, dateFilterCandidates: dateFilterCandidates().slice(0, 4).map(({ value, proximity }) => ({ value: value.slice(0, 60), proximity })), dateControlFound: false, dateControlTextBefore: null, dateDialogOpened: false, datePickerStructure: null, startValueAttempted: request.period.startDate, endValueAttempted: request.period.endDate, applyFound: false, applyClicked: false, dateControlTextAfter: null, observedPeriodAfter: null, tableReloaded: false };
        const dateFailure = (code: CampaignsFailureCode, message: string) => {
          failureReason = code === "REPORT_PERIOD_NOT_CONFIRMED" ? "WRONG_MONTH_REMAINED" : "DATE_CONTROL_NOT_FOUND";
          const control = dateFilter() ?? periodControl;
          provenPeriod();
          return failure(code, message, { ...readinessDiagnostics(), controls: visibleControlLabels(), date: { ...date, dateControlTextAfter: control ? text(control).slice(0, 120) : null, observedUrl: location.href, popovers: popovers().map((node) => label(node).slice(0, 300)).slice(0, 3) } });
        };
        // Klaviyo can replace the Campaigns toolbar (and with it the date control) while the page re-renders after a
        // filter change, so a click can land on a detached node and open nothing. The control is re-queried from the
        // live page for every click — never reused — and the click is retried (bounded) until the picker visibly opens.
        const pickerOpen = () => popovers().length > 0 || Boolean(Array.from(document.querySelectorAll("[role=option],[role=menuitem],[role=menuitemradio],[role=radio],button,li")).filter(visible).find((node) => /^custom\b/i.test(text(node))));
        let opened = false; let openAttempts = 0; let rowsBefore = "";
        const openDetails: Array<Record<string, unknown>> = []; date.openAttempts = openDetails;
        while (!opened && openAttempts < 3) {
          const control = await waitUntil(dateFilter, openAttempts === 0 ? 10_000 : 5_000);
          if (!control) break;
          openAttempts += 1; periodControl = control;
          if (openAttempts === 1) { date.dateControlFound = true; date.dateControlTextBefore = text(control).slice(0, 120); }
          rowsBefore = rowSignature();
          (control as HTMLElement).click();
          opened = Boolean(await waitUntil(pickerOpen, 4_000));
          openDetails.push({ attempt: openAttempts, opened, controlStillAttached: control.isConnected });
        }
        if (!openAttempts) return dateFailure("CAMPAIGNS_DATE_CONTROL_NOT_FOUND", "The Campaigns date-range control was not uniquely available.");
        date.dateDialogOpened = opened;
        if (!opened) return dateFailure("CAMPAIGNS_DATE_CONTROL_NOT_FOUND", "Clicking the Campaigns date-range control did not open its picker.");
        const custom = await waitUntil(() => Array.from(document.querySelectorAll("[role=option],[role=menuitem],[role=menuitemradio],[role=radio],button,[role=button],li,label")).filter(visible).find((node) => /^custom\b/i.test(text(node))) as HTMLElement | undefined, 3_000);
        if (custom) { custom.click(); await nextFrames(); }
        const dateInputLabel = (input: HTMLInputElement) => [input.name, input.id, input.getAttribute("aria-label"), input.placeholder, label(input)].filter(Boolean).join(" ");
        const resolveDateInputs = () => {
          const dateInputs = Array.from(document.querySelectorAll("input")).filter(visible).filter((node): node is HTMLInputElement => node instanceof HTMLInputElement)
            .filter((input) => !["hidden", "checkbox", "radio", "search", "file"].includes(input.type))
            .filter((input) => /date|start|end|from|to|\b(?:m{1,2}\/d{1,2}\/y{2,4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})\b/i.test([input.name, input.id, input.getAttribute("aria-label"), input.placeholder, input.value, label(input)].filter(Boolean).join(" ")) || input.type === "date");
          const startInputs = dateInputs.filter((input) => /start|from/i.test(dateInputLabel(input)));
          const endInputs = dateInputs.filter((input) => /end|to\b/i.test(dateInputLabel(input)));
          const starts = startInputs.length === 1 ? startInputs : dateInputs.length === 2 ? [dateInputs[0]!] : [];
          const ends = endInputs.length === 1 ? endInputs : dateInputs.length === 2 ? [dateInputs[1]!] : [];
          return { dateInputs, start: starts.length === 1 && ends.length === 1 && starts[0] !== ends[0] ? starts[0]! : null, end: starts.length === 1 && ends.length === 1 && starts[0] !== ends[0] ? ends[0]! : null };
        };
        // A calendar day is identified by its accessible date label, never by CSS classes.
        const dayCell = (iso: string) => {
          const wanted = [longDate(iso), formatCampaignDateInput(iso, { type: "text", value: "", placeholder: "" }), iso].map((value) => value.toLocaleLowerCase());
          return Array.from(document.querySelectorAll("button,[role=gridcell],[role=button],td")).filter(visible)
            .find((node) => { const name = key([node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("data-date")].filter(Boolean).join(" ")); return Boolean(name) && wanted.some((value) => name.includes(value)) && node.getAttribute("aria-disabled") !== "true"; }) as HTMLElement | undefined;
        };
        const calendarStructure = () => ({ grids: Array.from(document.querySelectorAll("[role=grid],table")).filter(visible).length, dayLabels: Array.from(document.querySelectorAll("[role=gridcell][aria-label],button[aria-label],td[aria-label]")).filter(visible).slice(0, 3).map((node) => node.getAttribute("aria-label")!.slice(0, 60)), monthHeadings: Array.from(document.querySelectorAll("[role=dialog] *,[data-popper-placement] *")).filter(visible).map(text).filter((value) => /^[A-Z][a-z]+ \d{4}$/.test(value)).slice(0, 4) });
        const pickCalendarDay = async (iso: string) => {
          for (let step = 0; step < 36; step += 1) {
            const cell = dayCell(iso);
            if (cell) { cell.click(); await nextFrames(); return true; }
            const headings = calendarStructure().monthHeadings.map((value) => new Date(`${value} 1 UTC`).getTime()).filter(Number.isFinite);
            const target = new Date(`${monthYear(iso)} 1 UTC`).getTime();
            const direction = headings.length && Math.min(...headings) > target ? /prev|previous|back/i : /next|forward/i;
            const navigate = controls().find((node) => direction.test(label(node)) && /month|prev|next/i.test(label(node))) as HTMLElement | undefined;
            if (!navigate) return false;
            navigate.click(); await pause(150);
          }
          return false;
        };
        const picker = await waitUntil(() => { const inputs = resolveDateInputs(); return inputs.start && inputs.end ? { kind: "inputs" as const, inputs } : dayCell(request.period.startDate) || calendarStructure().monthHeadings.length ? { kind: "calendar" as const, inputs } : null; }, 8_000);
        const structure = resolveDateInputs();
        date.datePickerStructure = { kind: picker?.kind ?? "unrecognized", inputs: structure.dateInputs.map((input) => ({ type: input.type, label: dateInputLabel(input).slice(0, 80), value: input.value.slice(0, 40) })), calendar: calendarStructure(), presets: popovers().flatMap((node) => Array.from(node.querySelectorAll("[role=option],[role=menuitem],[role=menuitemradio],button,li")).filter(visible).map(text)).filter(Boolean).slice(0, 15) };
        if (!picker) return dateFailure("CAMPAIGNS_DATE_CONTROL_NOT_FOUND", "The Campaigns date picker exposed neither start/end inputs nor a calendar.");
        if (picker.kind === "inputs") {
          // The shared period helper replaces any range kept from another report and proves the fields hold the
          // report's exact dates; Apply is never clicked on any other values.
          const periodEntry = (globalThis as unknown as { __tentionPeriodEntry?: PeriodEntryApi }).__tentionPeriodEntry;
          if (!periodEntry) return dateFailure("REPORT_PERIOD_NOT_CONFIRMED", "The shared period helper was not loaded, so the report month could not be set. Nothing was captured.");
          const fields = () => { const inputs = resolveDateInputs(); return inputs.start && inputs.end ? { start: inputs.start, end: inputs.end } : null; };
          const entry = await periodEntry.enterDateRange({ fields, startDate: request.period.startDate, endDate: request.period.endDate, format: (input, iso) => formatCampaignDateInput(iso, input) });
          date.entry = entry; date.pickerValuesEntered = entry.pickerValuesEntered; date.valuesAfterSet = entry.observed;
          if (!entry.ok) return dateFailure("REPORT_PERIOD_NOT_CONFIRMED", `Klaviyo's Campaigns date fields did not accept ${request.period.startDate} – ${request.period.endDate}; Apply was not clicked and nothing was captured.`);
        } else {
          const startPicked = await pickCalendarDay(request.period.startDate);
          const endPicked = startPicked && await pickCalendarDay(request.period.endDate);
          date.calendarPicked = { start: startPicked, end: Boolean(endPicked) };
          if (!startPicked || !endPicked) return dateFailure("CAMPAIGNS_DATE_CONTROL_NOT_FOUND", "The Campaigns calendar did not expose the report's start and end days.");
        }
        const apply = await waitUntil(() => controlBy(/^(?:apply|done|update|save)(?:\s+(?:range|dates?|filter))?$/i).find((node) => !(node as HTMLButtonElement).disabled && node.getAttribute("aria-disabled") !== "true") as HTMLElement | undefined, 5_000);
        date.applyFound = Boolean(apply);
        if (!apply) return dateFailure("CAMPAIGNS_DATE_CONTROL_NOT_FOUND", "The Campaigns date range could not be applied safely.");
        apply.click(); date.applyClicked = true;
        // Only Klaviyo's own rendering proves the period: the control must leave its rolling preset and
        // the page must show the exact range. A click alone is never evidence.
        const dateProof = await waitUntil(provenPeriod, 20_000);
        date.tableReloaded = rowSignature() !== rowsBefore;
        date.observedPeriodAfter = dateFilter() ? text(dateFilter()!).slice(0, 80) : null;
        if (!dateProof) return dateFailure("REPORT_PERIOD_NOT_CONFIRMED", "Klaviyo did not visibly confirm the requested report month after Apply.");
        return null;
      }
      if (!periodFromUrl) {
        for (;;) {
          const failed = await applyPeriod();
          if (!failed) break;
          // Only an Apply that Klaviyo did not reflect is re-applied — once, inside the period budget. A missing
          // control, or a second unreflected Apply, fails: a stale month is never captured.
          if (failed.ok || failed.code !== "REPORT_PERIOD_NOT_CONFIRMED" || monthApplyAttempts >= 2 || Date.now() >= overallDeadline - 5_000) return failed;
          failureReason = null;
        }
      }

      beginStage("table");
      const metricLabel = () => controlBy(/conversion metric|placed order/i).map(label).find((value) => /placed\s*order/i.test(value));
      const visibleMetricLabel = await waitUntil(metricLabel, 10_000);
      if (!visibleMetricLabel) return failure("CAMPAIGNS_METRIC_UNPROVEN", "The Campaigns listing did not visibly prove a Placed Order conversion metric.", { controls: controlBy(/conversion metric|placed order/i).map(label).slice(0, 10) });

      // The table is re-resolved on every read: Klaviyo replaces it after date, sort, and data updates.
      const resolveTable = () => {
        const tables = Array.from(document.querySelectorAll("table,[role=grid],[role=table]")).filter(visible);
        const selected = tables.map((table) => ({ table, headers: Array.from(table.querySelectorAll("thead th,[role=columnheader]")).filter(visible).map(text) }))
          .sort((a, b) => scoreHeaders(b.headers) - scoreHeaders(a.headers))[0];
        if (!selected || !selected.headers.some((header) => /placed\s*order/i.test(header))) return null;
        const headerIndex = (matcher: RegExp) => selected.headers.findIndex((header) => matcher.test(header));
        const indexes = { name: headerIndex(/campaign|name/i), status: headerIndex(/^status$/i), type: headerIndex(/^type$/i), date: headerIndex(/send.*date|date sent|sent/i), open: headerIndex(/open.*rate/i), click: headerIndex(/click.*rate/i), revenue: headerIndex(/placed\s*order/i) };
        const placedOrderHeader = Array.from(selected.table.querySelectorAll("thead th,[role=columnheader]")).filter(visible)[indexes.revenue] as HTMLElement | undefined;
        return { ...selected, indexes, placedOrderHeader };
      };
      const renderedRows = (table: Element) => Array.from(table.querySelectorAll("tbody tr,[role=row]")).filter(visible);
      const readyTable = await waitUntil(() => { const table = resolveTable(); return table && !loading() && renderedRows(table.table).length > 0 ? table : null; }, 25_000);
      if (!readyTable) {
        const table = resolveTable();
        const rowLayout = table ? Array.from(table.table.querySelectorAll("tbody tr,[role=row]")).slice(0, 4).map((row) => { const box = boxOf(row); return { display: getComputedStyle(row).display, width: Math.round(box.width), height: Math.round(box.height), cells: row.children.length }; }) : [];
        return failure("CAMPAIGNS_PAGE_NOT_READY", table ? "The Campaigns table showed a Placed Order column but no rendered campaign rows." : "The Campaigns table does not expose a Placed Order column.", { ...readinessDiagnostics(), headers: table?.headers ?? [], rowCount: table ? table.table.querySelectorAll("tbody tr,[role=row]").length : 0, rowLayout });
      }
      if ([readyTable.indexes.name, readyTable.indexes.status, readyTable.indexes.type, readyTable.indexes.revenue].some((index) => index < 0)) return failure("CAMPAIGNS_PAGE_NOT_READY", "The Campaigns table is missing required campaign, type, status, or Placed Order columns.", { headers: readyTable.headers });
      // A row's OWN cells: a cell inside a nested row (an expansion/child row rendered inside its parent) is not one of them.
      const cellNodesOf = (row: Element) => Array.from(row.querySelectorAll("td,[role=gridcell],[role=cell]")).filter((cell) => cell.parentElement?.closest("tr,[role=row]") === row && visible(cell));
      const cellsOf = (row: Element) => cellNodesOf(row).map(text);
      const isDataRow = (row: Element) => !row.querySelector("th,[role=columnheader]") && cellsOf(row).length > 0;
      const dataRows = (table: Element) => renderedRows(table).filter(isDataRow);
      const tableSignature = () => { const table = resolveTable(); return table ? JSON.stringify(dataRows(table.table).map(cellsOf)) : ""; };
      // ---- One shared campaign-row reader (Monthly and Weekly alike) ------------------------------------------------
      // Live 2026-12-18 (two Weekly accounts, 50% zoom): the table was visibly Sent-only, yet the Status check failed
      // with `non-Sent statuses: ""`. Every visible <tr>/[role=row] with any cell was treated as a campaign and read
      // `cells[statusIndex] ?? ""`, so a row with no campaign identity (spacer/filler, skeleton, expansion child,
      // single spanning cell) read status "" — while ranking had always dropped those nameless rows. A row counts as a
      // campaign only with campaign identity (a campaign name in the Campaign column); its status is resolved by meaning
      // (visible text → nested text → accessible name → the cell under the Status header → one unambiguous status
      // line in the row text), never by a fixed span structure. A REAL row whose status cannot be read stays "" with
      // statusSource "none" and still fails the Sent check.
      const STATUS_VALUE = /^(?:sent|draft|scheduled|cancell?ed|sending|paused|adding recipients|smart sending|preparing to send|\d+ of \d+ sent)$/i;
      const cleanStatus = (value: string | null | undefined) => normalize((value ?? "").normalize("NFKC"));
      const nameOfCell = (cell: Element | undefined) => { if (!cell) return ""; const link = cell.querySelector("a,[role=link]"); return link && text(link) ? text(link) : (((cell as HTMLElement).innerText || cell.textContent || "").split("\n").map(normalize).find(Boolean) ?? ""); };
      type StatusSource = "visible-text" | "nested-text" | "accessible-name" | "status-column" | "row-text" | "none";
      const statusFromCell = (cell: Element | undefined, source: StatusSource = "visible-text"): { raw: string; source: StatusSource } | null => {
        if (!cell) return null;
        const own = cleanStatus(text(cell));
        if (own) return { raw: own, source };
        const nested = Array.from(cell.querySelectorAll("*")).filter(visible).map((node) => cleanStatus(text(node))).find(Boolean);
        if (nested) return { raw: nested, source: source === "visible-text" ? "nested-text" : source };
        const named = [cell, ...Array.from(cell.querySelectorAll("[aria-label],[title]"))].map((node) => cleanStatus(node.getAttribute("aria-label") || node.getAttribute("title"))).find((value) => STATUS_VALUE.test(value));
        return named ? { raw: named, source: source === "visible-text" ? "accessible-name" : source } : null;
      };
      type ResolvedTable = NonNullable<ReturnType<typeof resolveTable>>;
      type ValueSource = "visible-text" | "nested-text" | "accessible-name" | "header-column" | "campaign-cell" | "row-text" | "none";
      interface CampaignRowRead {
        row: Element; realCampaignRow: boolean; structuralReason: string | null; campaignName: string; campaignType: string | null; rawStatus: string; statusSource: StatusSource; cells: Element[];
        rawPlacedOrder: string; placedOrder: { display: string; amount: number } | null; placedOrderSource: ValueSource;
        rawSendDate: string; sendDay: string | null; sendDateSource: ValueSource; openRate: string | null; clickRate: string | null;
      }
      // The cell(s) under a header, by geometry — used only when the header-mapped cell holds nothing readable.
      const cellsUnderHeader = (cells: Element[], table: ResolvedTable, matcher: RegExp) => {
        const header = Array.from(table.table.querySelectorAll("thead th,[role=columnheader]")).filter(visible).find((node) => matcher.test(text(node)));
        if (!header) return [];
        const box = boxOf(header);
        return cells.filter((cell) => { const cellBox = boxOf(cell); const center = cellBox.left + cellBox.width / 2; return center >= box.left && center <= box.right; });
      };
      /** The Placed Order value: the header-mapped cell's visible text, then its nested text / accessible name, then the cell under the header. */
      const placedOrderOf = (cells: Element[], table: ResolvedTable): { raw: string; money: { display: string; amount: number } | null; source: ValueSource } => {
        const fromCell = (cell: Element | undefined, source: ValueSource): { raw: string; money: { display: string; amount: number } | null; source: ValueSource } | null => {
          if (!cell) return null;
          const own = text(cell);
          if (parseCampaignMoney(own)) return { raw: own, money: parseCampaignMoney(own), source };
          const nested = Array.from(cell.querySelectorAll("*")).filter(visible).map(text).find((value) => parseCampaignMoney(value));
          if (nested) return { raw: nested, money: parseCampaignMoney(nested), source: source === "visible-text" ? "nested-text" : source };
          const named = [cell, ...Array.from(cell.querySelectorAll("[aria-label],[title]"))].map((node) => normalize(node.getAttribute("aria-label") || node.getAttribute("title"))).find((value) => parseCampaignMoney(value));
          if (named) return { raw: named, money: parseCampaignMoney(named), source: source === "visible-text" ? "accessible-name" : source };
          return own ? { raw: own, money: null, source } : null;
        };
        const mapped = fromCell(cells[table.indexes.revenue], "visible-text");
        if (mapped?.money) return mapped;
        const under = cellsUnderHeader(cells, table, /placed\s*order/i);
        const geometric = under.length === 1 && under[0] !== cells[table.indexes.revenue] ? fromCell(under[0], "header-column") : null;
        return geometric?.money ? geometric : mapped ?? { raw: "", money: null, source: "none" };
      };
      /**
       * The send day: the header-mapped Send date cell, else a date in the campaign cell's subtext, else exactly one
       * distinct date among the row's lines. Year-less dates are placed only inside the report period.
       */
      const sendDateOf = (cells: Element[], row: Element, table: ResolvedTable): { raw: string; day: string | null; source: ValueSource } => {
        const parse = (value: string) => campaignSendDay(value, request.clientTimezone, request.period);
        const dated = table.indexes.date >= 0 ? text(cells[table.indexes.date] ?? document.createElement("i")) : "";
        if (dated && parse(dated)) return { raw: dated, day: parse(dated), source: "visible-text" };
        // Text lines of a node: its visible leaf elements (Klaviyo's subtext blocks), plus innerText lines when Chrome provides them.
        const linesOf = (node: Element | undefined) => node ? [...new Set([...Array.from(node.querySelectorAll("*")).filter((leaf) => leaf.children.length === 0 && visible(leaf)).map(text), ...((node as HTMLElement).innerText || "").split("\n").map(normalize)].filter(Boolean))] : [];
        const nameCell = cells[table.indexes.name];
        const name = nameOfCell(nameCell);
        const inName = linesOf(nameCell).filter((line) => line !== name).find((line) => parse(line));
        if (inName) return { raw: inName, day: parse(inName), source: "campaign-cell" };
        const days = [...new Map(linesOf(row).filter((line) => parse(line)).map((line) => [parse(line), line] as const)).entries()];
        if (days.length === 1) return { raw: days[0]![1], day: days[0]![0], source: "row-text" };
        return { raw: dated, day: null, source: dated ? "visible-text" : "none" };
      };
      const readCampaignRow = (row: Element, table: ResolvedTable, values = true): CampaignRowRead => {
        const cells = cellNodesOf(row);
        const { indexes } = table;
        const typeCell = cells[indexes.type];
        const channel = typeCell ? campaignChannel([text(typeCell), ...Array.from(typeCell.querySelectorAll("[aria-label],[title],[data-testid],[data-icon],svg title,img[alt]")).flatMap((node) => node.tagName.toLowerCase() === "title" ? [node.textContent] : [node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("data-testid"), node.getAttribute("data-icon"), node.getAttribute("alt")])]) : null;
        const campaignName = cells.length ? nameOfCell(cells[indexes.name]) : "";
        const level = Number(row.getAttribute("aria-level") ?? "1");
        const structuralReason = row.querySelector("th,[role=columnheader]") ? "header-row"
          : !cells.length ? "no-cells"
          : /\b(?:skeleton|shimmer|placeholder)\b/i.test(`${row.getAttribute("class") ?? ""} ${row.getAttribute("data-testid") ?? ""}`) ? "loading-placeholder"
          : Number.isFinite(level) && level > 1 ? "expansion-child"
          : cells.length * 2 < table.headers.length ? "spanning-cell"
          : !campaignName ? "no-campaign-identity"
          : null;
        let status = statusFromCell(cells[indexes.status]);
        if (!status && !structuralReason) {
          // The cell under the Status header (geometry, not index): a row whose cells do not line up with the headers.
          const header = Array.from(table.table.querySelectorAll("thead th,[role=columnheader]")).filter(visible).find((node) => /^status$/i.test(text(node)));
          if (header) {
            const box = boxOf(header);
            const under = cells.filter((cell) => { const cellBox = boxOf(cell); const center = cellBox.left + cellBox.width / 2; return center >= box.left && center <= box.right; });
            if (under.length === 1) status = statusFromCell(under[0], "status-column");
          }
          // Guarded row text: exactly one distinct line of the row that is itself a status value.
          if (!status) {
            const lines = [...new Set(((row as HTMLElement).innerText || "").split("\n").map(cleanStatus).filter((line) => STATUS_VALUE.test(line)))];
            if (lines.length === 1) status = { raw: lines[0]!, source: "row-text" };
          }
        }
        // Values are read only when asked: the Status handshake polls rows every 300 ms and needs identity + status only.
        const placed = structuralReason || !values ? { raw: "", money: null, source: "none" as const } : placedOrderOf(cells, table);
        const sent = structuralReason || !values ? { raw: "", day: null, source: "none" as const } : sendDateOf(cells, row, table);
        return { row, realCampaignRow: !structuralReason, structuralReason, campaignName, campaignType: channel ? channel.toLocaleLowerCase() : null, rawStatus: (status?.raw ?? "").slice(0, 40), statusSource: status?.source ?? "none", cells,
          rawPlacedOrder: placed.raw.slice(0, 80), placedOrder: placed.money, placedOrderSource: placed.source, rawSendDate: sent.raw.slice(0, 80), sendDay: sent.day, sendDateSource: sent.source,
          openRate: indexes.open >= 0 && cells[indexes.open] ? text(cells[indexes.open]!) : null, clickRate: indexes.click >= 0 && cells[indexes.click] ? text(cells[indexes.click]!) : null };
      };
      /** Every rendered row, read once from the live table (re-queried by the caller: no element is reused across reads). */
      const readTableRows = (table: ResolvedTable, values = true) => renderedRows(table.table).map((row) => readCampaignRow(row, table, values));
      const campaignRowsOf = (table: ResolvedTable, values = true) => readTableRows(table, values).filter((read) => read.realCampaignRow);
      /**
       * Why a real campaign row does or does not qualify for Top Campaigns (Sent, a Placed Order value, sent inside the
       * report period). The business rule is unchanged; every rejection is now named per row.
       */
      type RejectionReason = "status-not-sent" | "no-placed-order-value" | "placed-order-unparsed" | "send-date-unavailable" | "send-date-unparsed" | "send-date-outside-period" | "send-date-ambiguous";
      const rejectionOf = (read: CampaignRowRead): RejectionReason | null => classifyCampaignStatus(read.rawStatus) !== "SENT" ? "status-not-sent"
        : !read.placedOrder ? (read.rawPlacedOrder && !/^(?:—|–|-(?!\d)|n\/?a\b|null\b)/i.test(read.rawPlacedOrder) ? "placed-order-unparsed" : "no-placed-order-value")
        : read.sendDay === null ? (!read.rawSendDate ? "send-date-unavailable" : (() => { const placed = placeYearlessSendDay(read.rawSendDate, request.period); return placed.outcome === "ambiguous" ? "send-date-ambiguous" : placed.outcome === "outside-period" ? "send-date-outside-period" : "send-date-unparsed"; })())
        : read.sendDay < request.period.startDate || read.sendDay > request.period.endDate ? "send-date-outside-period" : null;
      const rowDiagnostic = (read: CampaignRowRead) => { const rejectionReason = read.realCampaignRow ? rejectionOf(read) : null; return { campaignName: read.campaignName.slice(0, 60), campaignType: read.campaignType, rawStatus: read.rawStatus, statusSource: read.statusSource, normalizedStatus: classifyCampaignStatus(read.rawStatus),
        rawPlacedOrder: read.rawPlacedOrder, parsedPlacedOrder: read.placedOrder ? read.placedOrder.amount : null, placedOrderDisplay: read.placedOrder ? read.placedOrder.display : null, placedOrderSource: read.placedOrderSource,
        rawSendDate: read.rawSendDate, parsedSendDay: read.sendDay, sendDateSource: read.sendDateSource, qualifying: read.realCampaignRow && rejectionReason === null, rejectionReason,
        realCampaignRow: read.realCampaignRow, structuralReason: read.structuralReason, cellCount: read.cells.length, rowText: text(read.row).slice(0, 120) }; };
      // Status filter: Klaviyo's own Status filter is set to Sent only, so Canceled/Draft/Scheduled campaigns are
      // removed from the table itself — never merely skipped while they stay visible between ranked rows. Nothing
      // about the menu's markup is assumed: the chip is found by its visible text or accessible name, a menu counts
      // as open only when status options become visible outside the table, and both the filter's own state and the
      // re-rendered rows must prove Sent-only. Every step is recorded so a failure says exactly where it stopped.
      const STATUS_NAMES = /^(?:sent|draft|scheduled|cancell?ed|sending|paused|adding recipients|smart sending|preparing to send)$/i;
      const outsideTable = (node: Element) => !node.closest("table,thead,tbody,[role=grid],[role=table],[role=row],[role=columnheader],[role=gridcell],[role=cell]");
      const statuses = () => { const table = resolveTable(); return table ? campaignRowsOf(table, false).map((read) => read.rawStatus) : []; };
      // Rows are Sent-only when every Status cell classifies as SENT ("Sent" for Email, "N of N sent" for SMS).
      const isSentStatus = (value: string) => classifyCampaignStatus(value) === "SENT";
      const onlySent = () => { const values = statuses(); return values.length > 0 && values.every(isSentStatus); };
      /** Each distinct (channel, raw status) seen once, and every row whose status is not SENT — for Copy Diagnostics. */
      const rowStatusEvidence = () => {
        const table = resolveTable();
        const representative: Array<{ campaignType: string | null; rawStatus: string; normalizedStatus: CampaignStatusClass }> = [];
        const rejectedRows: Array<{ campaign: string; campaignType: string | null; rawStatus: string; statusSource: StatusSource; normalizedStatus: CampaignStatusClass }> = [];
        const rowDiagnostics: Array<ReturnType<typeof rowDiagnostic>> = [];
        if (!table) return { representative, rejectedRows, rowDiagnostics, structuralRowCount: 0 };
        const seen = new Set<string>(); let structuralRowCount = 0;
        for (const read of readTableRows(table)) {
          if (rowDiagnostics.length < 15) rowDiagnostics.push(rowDiagnostic(read));
          if (!read.realCampaignRow) { structuralRowCount += 1; continue; }
          const { campaignType, rawStatus } = read;
          const normalizedStatus = classifyCampaignStatus(rawStatus);
          const signature = `${campaignType}|${rawStatus}`;
          if (!seen.has(signature) && representative.length < 8) { seen.add(signature); representative.push({ campaignType, rawStatus, normalizedStatus }); }
          if (normalizedStatus !== "SENT" && rejectedRows.length < 10) rejectedRows.push({ campaign: read.campaignName.split(" ").slice(0, 8).join(" ").slice(0, 60), campaignType, rawStatus, statusSource: read.statusSource, normalizedStatus });
        }
        return { representative, rejectedRows, rowDiagnostics, structuralRowCount };
      };
      const clickable = (node: Element) => (node.closest("button,[role=button],[role=combobox],[aria-haspopup],a,[tabindex]") ?? node) as HTMLElement;
      const statusControl = (): HTMLElement | undefined => {
        const candidates = Array.from(document.querySelectorAll("button,[role=button],[role=combobox],[aria-haspopup],[tabindex],div,span,label"))
          // Cheap textContent screen first: innerText and layout are read only for the few plausible nodes.
          .filter((node) => { const raw = node.textContent ?? ""; return (raw.length <= 60 && /^\s*status\b/i.test(raw)) || /\bstatus\b/i.test(node.getAttribute("aria-label") ?? ""); })
          .filter((node) => visible(node) && outsideTable(node) && !node.closest("[role=dialog],[role=listbox],[role=menu],[data-popper-placement]"))
          .filter((node) => { const shown = text(node); return (shown.length <= 30 && /^status\b/i.test(shown)) || /\bstatus\b/i.test(node.getAttribute("aria-label") ?? ""); })
          .map(clickable);
        return [...new Set(candidates)].sort((left, right) => { const a = boxOf(left); const b = boxOf(right); return a.width * a.height - b.width * b.height; })[0];
      };
      // Options are leaf-most visible elements whose own text is exactly a status name, outside the table and chip,
      // that were not already on the page before the menu was opened.
      let menuBaseline = new Set<Element>();
      const statusOptions = () => {
        const chip = statusControl();
        const leaves = Array.from(document.querySelectorAll("body *")).filter((node) => { const raw = node.textContent ?? ""; return raw.length <= 40 && STATUS_NAMES.test(normalize(raw)); }).filter((node) => outsideTable(node) && !(chip && chip.contains(node)) && STATUS_NAMES.test(text(node)) && visible(node) && !Array.from(node.children).some((child) => STATUS_NAMES.test(text(child))));
        return leaves.map((node) => (node.closest("[role=option],[role=menuitemcheckbox],[role=menuitemradio],[role=menuitem],[role=checkbox],label,li,button,[role=button]") ?? node) as HTMLElement)
          .filter((node, index, all) => all.indexOf(node) === index && !menuBaseline.has(node));
      };
      const optionState = (option: Element): "checked" | "unchecked" | "unknown" => {
        const box = option.matches("input") ? option as HTMLInputElement : option.querySelector<HTMLInputElement>("input[type=checkbox],input[type=radio]") ?? (option.closest("label")?.querySelector<HTMLInputElement>("input[type=checkbox],input[type=radio]") ?? null);
        if (box) return box.checked ? "checked" : "unchecked";
        const marked = [option, ...Array.from(option.querySelectorAll("[aria-checked],[aria-selected],[data-state]"))].map((node) => node.getAttribute("aria-checked") ?? node.getAttribute("aria-selected") ?? node.getAttribute("data-state")).find((value) => value !== null);
        return marked === undefined || marked === null ? "unknown" : /^(?:true|mixed|checked|on)$/i.test(marked) ? "checked" : "unchecked";
      };
      const describe = (node: Element) => ({ tag: node.tagName.toLowerCase(), role: node.getAttribute("role"), ariaLabel: (node.getAttribute("aria-label") ?? "").slice(0, 40) || null, haspopup: node.getAttribute("aria-haspopup"), expanded: node.getAttribute("aria-expanded"), text: text(node).slice(0, 40) });
      const pointer = (node: HTMLElement, types: readonly string[]) => {
        const box = boxOf(node); const init = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
        const Pointer = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
        for (const type of types) node.dispatchEvent(type.startsWith("pointer") ? new Pointer(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true } as PointerEventInit) : new MouseEvent(type, init));
      };
      const statusCounts = () => { const all = statuses(); const count = (matcher: RegExp) => all.filter((value) => matcher.test(value)).length; return { SENT_ROWS: all.filter(isSentStatus).length, CANCELLED_ROWS: count(/^cancell?ed$/i), DRAFT_ROWS: count(/^draft$/i), SCHEDULED_ROWS: count(/^scheduled$/i) }; };
      const statusFilter: Record<string, unknown> = { initiallySentOnly: onlySent(), statusesBefore: [...new Set(statuses())] };
      const statusFailure = (code: CampaignsFailureCode, message: string) => {
        const chip = statusControl();
        Object.assign(statusFilter, { STATUS_TEXT_AFTER: chip ? text(chip) : null, VISIBLE_ROW_STATUSES_AFTER: [...new Set(statuses())], ...statusCounts(), EXACT_FAILURE_CODE: code,
          filterBar: Array.from(document.querySelectorAll("button,[role=button],[role=combobox],[aria-haspopup]")).filter((node) => visible(node) && outsideTable(node) && text(node).length <= 30).slice(0, 25).map(describe) });
        return failure(code, message, { statusFilter });
      };
      // ---- Status = Sent readiness handshake ------------------------------------------------------------------------
      // Klaviyo applies a filter asynchronously: the toolbar and chip re-render (the chip can vanish for a moment), the
      // table is replaced, stale rows can show while data loads. So the page is read FRESH on every poll, and the
      // handshake tells "still settling" (something changed recently or a loader is visible — wait) from "settled in the
      // wrong state" (quiet for SETTLE_QUIET_MS but not Sent-only — re-apply Sent, at most MAX_STATUS_APPLICATIONS times).
      // Success needs BOTH: the rendered rows read Sent-only identically three polls in a row with nothing loading, and
      // the filter itself shows Sent (its chip names Sent, or its menu had exactly Sent checked). Nothing is loosened:
      // a page that never reaches that state inside the budget still fails with the exact reason.
      const periodSnapshot = readinessSnapshot;
      readinessSnapshot = () => {
        const chip = statusControl(); const table = resolveTable();
        const evidence = rowStatusEvidence();
        return { ...periodSnapshot(), observedStatus: chip ? text(chip).slice(0, 60) : null, observedStatusFilter: chip ? text(chip).slice(0, 60) : null, tableReady: Boolean(table && renderedRows(table.table).length), tableStable: (statusFilter.tableStable as boolean | undefined) ?? null, rowCount: table ? campaignRowsOf(table, false).length : 0, renderedRowCount: table ? renderedRows(table.table).length : 0,
          filterApplyAttempts: applications.length, settleDurationMs: (statusFilter.settleDurationMs as number | undefined) ?? null, rowStatuses: [...new Set(statuses())].slice(0, 6), rowStatusEvidence: evidence.representative, rejectedRows: evidence.rejectedRows, structuralRowCount: evidence.structuralRowCount, rowDiagnostics: evidence.rowDiagnostics };
      };
      const SETTLE_QUIET_MS = 2_000; const MAX_STATUS_APPLICATIONS = 3; const NO_DATA_QUIET_MS = 8_000; const CHIP_MISSING_MAX_MS = 8_000;
      const chipNamesSent = (value: string | null) => Boolean(value && /\bsent\b/i.test(value) && !/\b(?:draft|scheduled|cancell?ed)\b/i.test(value));
      const applications: Array<Record<string, unknown>> = [];
      statusFilter.applications = applications;
      let menuProvedSentOnly = false; let everOpened = false; let everFoundControl = false; let chipEverNamedSent = false;
      let firstApplicationAt: number | null = null;
      /** One application of Status = Sent, like a user: open the menu, leave only Sent checked, apply/close. Every element is re-queried. */
      const applySent = async (): Promise<"applied" | "no-control" | "no-menu"> => {
        const record: Record<string, unknown> = { at: Date.now() - adapterStartedAt };
        applications.push(record); firstApplicationAt ??= Date.now();
        const control = await waitUntil(statusControl, applications.length === 1 ? 10_000 : 3_000);
        record.controlFound = Boolean(control);
        if (applications.length === 1) { statusFilter.STATUS_CONTROL_FOUND = Boolean(control); if (control) { statusFilter.STATUS_TEXT_BEFORE = text(control); statusFilter.statusControl = describe(control); } }
        if (!control) return "no-control";
        everFoundControl = true;
        menuBaseline = new Set(statusOptions());
        const sentOption = () => statusOptions().find((option) => /^sent$/i.test(text(option)));
        // Open like a user would, confirming each way actually opened the menu before trying the next.
        const openMenu = async (): Promise<boolean> => {
          if (sentOption()) return true;
          const ways: Array<[string, () => void]> = [
            ["click", () => statusControl()?.click()],
            ["pointer", () => { const chip = statusControl(); if (chip) pointer(chip, ["pointerdown", "mousedown", "pointerup", "mouseup"]); }],
            ["keyboard", () => { const chip = statusControl(); chip?.focus(); for (const key of ["Enter", "ArrowDown"]) chip?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); }],
          ];
          for (const [way, act] of ways) {
            act(); statusFilter.STATUS_CLICKED = true; statusFilter.openedBy = way; record.openedBy = way;
            if (await waitUntil(() => Boolean(sentOption()), 4_000)) return true;
          }
          return false;
        };
        const opened = await openMenu();
        record.menuOpened = opened;
        if (applications.length === 1 || opened) {
          statusFilter.MENU_OPENED = opened;
          statusFilter.MENU_OPTIONS = statusOptions().map((option) => ({ ...describe(option), state: optionState(option) })).slice(0, 15);
          statusFilter.SENT_OPTION_FOUND = Boolean(sentOption());
        }
        if (!opened) return "no-menu";
        everOpened = true;
        record.sentStateBefore = optionState(sentOption()!);
        if (applications.length === 1) statusFilter.SENT_OPTION_STATE_BEFORE = record.sentStateBefore;
        // Select only Sent: deselect any other checked status, then select Sent. A single-select menu may close after a
        // choice, so it is re-opened before each further change. The option is re-found after every click: Klaviyo can
        // replace the menu, and a click on a detached node registers nothing.
        const toggle = async (matcher: RegExp, wanted: boolean): Promise<boolean> => {
          if (!await openMenu()) return false;
          const option = statusOptions().find((candidate) => matcher.test(text(candidate)));
          if (!option) return !wanted;
          const state = optionState(option);
          if ((state === "checked") === wanted && state !== "unknown") return true;
          if (state === "unknown" && !wanted) return true;
          const targetOf = (node: HTMLElement) => (node.matches("input") ? node : node.querySelector<HTMLElement>("input[type=checkbox],input[type=radio]") ?? node) as HTMLElement;
          targetOf(option).click();
          const live = () => statusOptions().find((candidate) => matcher.test(text(candidate)));
          const settled = await waitUntil(() => { const current = live(); return !current || optionState(current) === (wanted ? "checked" : "unchecked") || optionState(current) === "unknown"; }, 3_000);
          if (!settled) {
            const fresh = live() ?? option;
            pointer(targetOf(fresh), ["pointerdown", "mousedown", "pointerup", "mouseup"]); await pause(300);
            const after = live();
            if (after && optionState(after) !== (wanted ? "checked" : "unchecked") && optionState(after) !== "unknown") record.clickNotRegistered = true;
          }
          return true;
        };
        for (const option of statusOptions()) if (!/^sent$/i.test(text(option)) && optionState(option) === "checked") await toggle(new RegExp(`^${text(option)}$`, "i"), false);
        record.sentClicked = await toggle(/^sent$/i, true);
        statusFilter.SENT_CLICKED = record.sentClicked;
        const menuStates = statusOptions().map((option) => [text(option), optionState(option)] as const);
        record.menuStateAfterSelection = menuStates; statusFilter.menuStateAfterSelection = menuStates;
        const provedNow = menuStates.some(([name, state]) => /^sent$/i.test(name) && state === "checked") && menuStates.every(([name, state]) => /^sent$/i.test(name) || state !== "checked");
        menuProvedSentOnly = provedNow || (menuProvedSentOnly && menuStates.length === 0);
        const apply = Array.from(document.querySelectorAll("button,[role=button]")).filter((node) => visible(node) && outsideTable(node)).find((node) => /^(?:apply|done|save|update|apply filters?)$/i.test(text(node))) as HTMLElement | undefined;
        statusFilter.APPLY_REQUIRED = Boolean(apply); record.applyRequired = Boolean(apply);
        if (apply) { apply.click(); statusFilter.APPLY_CLICKED = true; record.applyClicked = true; }
        else if (sentOption()) {
          // Close the menu the way a user would; a menu that applies on selection is already applied.
          const active = (document.activeElement ?? document.body) as HTMLElement;
          for (const target of [active, document.body]) target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
          statusFilter.APPLY_CLICKED = false; record.applyClicked = false;
        }
        return "applied";
      };
      /**
       * Brings the page to Status = Sent inside the current stage budget. Returns the UI proof, or a typed failure only
       * once the bounded handshake has proven Sent could not be applied (or that no Sent campaign exists).
       */
      const ensureSentOnly = async (): Promise<{ proof: string } | { failure: CampaignsAdapterResult }> => {
        const initiallySentOnly = Boolean(statusFilter.initiallySentOnly) && applications.length === 0;
        const started = Date.now(); const applicationsAtStart = applications.length;
        const chipShowedSentBefore = (() => { const chip = statusControl(); return chipNamesSent(chip ? text(chip) : null); })();
        if (!initiallySentOnly && applications.length === 0) {
          const outcome = await applySent();
          if (outcome === "no-control") { failureReason = "CONTROL_NOT_FOUND"; return { failure: statusFailure("TOP_CAMPAIGNS_STATUS_FILTER_NOT_FOUND", "The Campaigns Status filter was not found, so the table could not be limited to Sent campaigns.") }; }
        }
        let lastSignature = ""; let lastChip: string | null | undefined; let lastChangeAt = Date.now(); let stableReads = 0; let lastLoading = false;
        let transitions = 0; let signatureAtLastApplication = tableSignature(); let rerenderedSinceApplication = false; let chipMissingSince: number | null = null;
        // A filter that already showed Sent when (re-)applied gives the table nothing to re-render: never TABLE_NOT_RERENDERED.
        let chipNamedSentAtApplication = chipShowedSentBefore;
        for (;;) {
          const chip = statusControl(); const chipText = chip ? text(chip) : null;
          const values = statuses(); const signature = tableSignature(); const busy = loading();
          const rowsSentOnly = values.length > 0 && values.every(isSentStatus);
          if (chipNamesSent(chipText)) chipEverNamedSent = true;
          if (signature !== signatureAtLastApplication) rerenderedSinceApplication = true;
          // The chip vanishes while Klaviyo re-renders its toolbar: that is settling, not a wrong state (bounded).
          chipMissingSince = chip ? null : chipMissingSince ?? Date.now();
          const chipStillRerendering = chipMissingSince !== null && Date.now() - chipMissingSince < CHIP_MISSING_MAX_MS;
          if (signature !== lastSignature || chipText !== lastChip || busy !== lastLoading) {
            if (lastChip !== undefined) transitions += 1;
            lastChangeAt = Date.now(); lastSignature = signature; lastChip = chipText; lastLoading = busy;
            stableReads = rowsSentOnly && !busy ? 1 : 0;
          } else if (rowsSentOnly && !busy) stableReads += 1;
          else stableReads = 0;
          const uiProof = chipNamesSent(chipText) ? "status-chip-names-sent" : menuProvedSentOnly ? "menu-sent-only-checked" : initiallySentOnly && applications.length === 0 ? "table-already-sent-only" : null;
          Object.assign(statusFilter, { settleTransitions: transitions, lastObservedChip: chipText, lastObservedLoading: busy, tableStable: !busy && (stableReads >= 3 || Date.now() - lastChangeAt >= SETTLE_QUIET_MS) });
          if (stableReads >= 3 && uiProof) {
            statusFilter.settleDurationMs = Date.now() - (firstApplicationAt ?? started);
            return { proof: uiProof };
          }
          const quietFor = Date.now() - lastChangeAt;
          const quiet = quietFor >= SETTLE_QUIET_MS && !busy && !chipStillRerendering;
          // Sent is shown by the filter and the table has stayed empty: the month has no Sent campaign.
          if (values.length === 0 && !busy && quietFor >= NO_DATA_QUIET_MS && (chipNamesSent(chipText) || menuProvedSentOnly)) {
            failureReason = "NO_SENT_CAMPAIGNS";
            return { failure: statusFailure("TOP_CAMPAIGNS_NO_DATA", "No Sent campaigns exist for the selected report month.") };
          }
          // Settled in a wrong state (rows not Sent-only, or the filter does not show Sent): re-apply, within limits.
          if (quiet && !(rowsSentOnly && uiProof) && applications.length - applicationsAtStart < MAX_STATUS_APPLICATIONS && Date.now() < overallDeadline - 4_000) {
            signatureAtLastApplication = tableSignature(); rerenderedSinceApplication = false; chipMissingSince = null; chipNamedSentAtApplication = chipNamesSent(chipText);
            await applySent();
            lastChip = undefined; lastChangeAt = Date.now();
            continue;
          }
          if (Date.now() >= overallDeadline) {
            // Bounded handshake exhausted: name exactly what was observed.
            if (!everFoundControl && applications.length > 0) { failureReason = "CONTROL_NOT_FOUND"; return { failure: statusFailure("TOP_CAMPAIGNS_STATUS_FILTER_NOT_FOUND", "The Campaigns Status filter was not found, so the table could not be limited to Sent campaigns.") }; }
            if (applications.length > 0 && !everOpened) { failureReason = "MENU_NOT_OPENED"; return { failure: statusFailure("TOP_CAMPAIGNS_STATUS_MENU_NOT_OPENED", "Clicking the Campaigns Status filter did not show its status options.") }; }
            failureReason = busy ? "STILL_LOADING"
              : applications.some((record) => record.clickNotRegistered) && !chipNamesSent(chipText) && !menuProvedSentOnly ? "CLICK_NOT_REGISTERED"
              : chipEverNamedSent && !chipNamesSent(chipText) && !menuProvedSentOnly ? "FILTER_REVERTED"
              : rowsSentOnly && !uiProof ? "FILTER_UI_NOT_SENT"
              : values.length > 0 && !rowsSentOnly && !rerenderedSinceApplication && !chipNamedSentAtApplication ? "TABLE_NOT_RERENDERED"
              : values.length > 0 && !rowsSentOnly ? "NON_SENT_ROWS_REMAIN"
              : "TIMEOUT";
            if (values.length === 0 && !busy && (chipNamesSent(chipText) || menuProvedSentOnly)) { failureReason = "NO_SENT_CAMPAIGNS"; return { failure: statusFailure("TOP_CAMPAIGNS_NO_DATA", "No Sent campaigns exist for the selected report month.") }; }
            return { failure: statusFailure("TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", rowsSentOnly
              ? "The rows read Sent-only, but the Status filter itself did not show a Sent-only selection."
              : (() => { const rejected = rowStatusEvidence().rejectedRows; return `The Campaigns table did not settle to Sent campaigns only after the Status filter was applied (${failureReason}; non-Sent statuses: ${[...new Set(rejected.map((row) => `"${row.rawStatus}"`))].join(", ") || "none"}; rows: ${rejected.slice(0, 5).map((row) => `campaignName: ${row.campaign || "(none)"}, rawStatus: "${row.rawStatus}", statusSource: ${row.statusSource}`).join(" | ") || "none"}).`; })()) };
          }
          await pause(300);
        }
      };
      beginStage("status");
      const firstStatus = await ensureSentOnly();
      if ("failure" in firstStatus) return firstStatus.failure;
      let statusProof = firstStatus.proof;
      // Month + Status handshake: changing a filter can make Klaviyo re-render (or restore a saved) date range. Both are
      // re-read from the fresh page together; a drifted month is re-applied and Sent re-proven, inside their own budget.
      beginStage("reconcile");
      for (let round = 0; round < 2; round += 1) {
        const monthHolds = await waitUntil(provenPeriod, 4_000);
        if (monthHolds) break;
        if (round === 1 || monthApplyAttempts >= 3) { failureReason = "WRONG_MONTH_REMAINED"; return failure("REPORT_PERIOD_NOT_CONFIRMED", "The Campaigns date filter no longer showed the report month after the Status filter was applied, and re-applying it did not hold."); }
        const monthFailed = await applyPeriod();
        if (monthFailed) return monthFailed;
        const again = await ensureSentOnly();
        if ("failure" in again) return again.failure;
        statusProof = again.proof;
      }
      const chipAfter = statusControl();
      Object.assign(statusFilter, { STATUS_TEXT_AFTER: chipAfter ? text(chipAfter) : null, VISIBLE_ROW_STATUSES_AFTER: [...new Set(statuses())], ...statusCounts() });
      statusFilter.uiStateProof = statusProof;
      beginStage("ranking");
      // Sort proof is the rendered Placed Order values themselves, read in table order: Klaviyo's sort arrow and
      // aria-sort have both disagreed with the rendered order in live runs (65304473, 92cc9fbc).
      let rankingMethod: CampaignsEvidence["rankingMethod"] = "complete-result-set";
      const columnValues = () => { const table = resolveTable(); return table ? campaignRowsOf(table).map((read) => read.placedOrder ? read.placedOrder.amount : null).filter((value): value is number => value !== null) : []; };
      const ariaSortOf = () => { const header = resolveTable()?.placedOrderHeader; if (!header) return null; const marked = header.closest("[aria-sort]") ?? header.querySelector("[aria-sort]"); return (marked?.getAttribute("aria-sort") ?? (/\bdescending\b/i.test(label(header)) ? "descending" : /\bascending\b/i.test(label(header)) ? "ascending" : null)); };
      const ordered = (values: number[], direction: 1 | -1) => values.every((value, index) => index === 0 || direction * (value - values[index - 1]!) <= 0);
      const valuesBefore = columnValues();
      const sortDiagnostics: Record<string, unknown> = { headerFound: Boolean(readyTable.placedOrderHeader), ariaSortBefore: ariaSortOf(), valuesBefore: valuesBefore.slice(0, 6), clicks: 0, statusFilter };
      const sortState = () => {
        const values = columnValues();
        if (values.length >= 1 && ordered(values, 1) && (values.length === 1 || values[0]! > values[values.length - 1]! || values.every((value) => value === values[0]))) return "descending";
        return values.length >= 2 && ordered(values, -1) ? "ascending" : null;
      };
      // Proven when Klaviyo marks the column descending over descending values, or when our header click
      // re-renders the values into descending order. Rows that merely happen to be in order are not a sort:
      // more rows may still load below them, so those go through the complete-result-set path instead.
      if (sortState() === "descending" && ariaSortOf() === "descending") rankingMethod = "klaviyo-native-sort";
      else if (readyTable.placedOrderHeader) {
        for (let click = 0; click < 3 && rankingMethod !== "klaviyo-native-sort"; click += 1) {
          const header = resolveTable()?.placedOrderHeader; if (!header) break;
          const before = JSON.stringify(columnValues());
          ((header.querySelector("button,[role=button]") ?? header) as HTMLElement).click(); sortDiagnostics.clicks = click + 1;
          // Wait for this click's re-render (the values change), then classify the new rendered order.
          const rerendered = await waitUntil(() => !loading() && JSON.stringify(columnValues()) !== before, 6_000);
          const state = rerendered ? sortState() : null;
          sortDiagnostics[`stateAfterClick${click + 1}`] = state ?? "unordered";
          if (state === "descending") rankingMethod = "klaviyo-native-sort";
        }
      }
      Object.assign(sortDiagnostics, { ariaSortAfter: ariaSortOf(), valuesAfter: columnValues().slice(0, 6), rankingMethod });
      const readRows = () => {
        const table = resolveTable();
        if (!table) return null;
        const rowElements = renderedRows(table.table);
        // ONE parsed row per real campaign row (the shared reader): status, Placed Order, send day and rates all come
        // from it, so readiness, ranking, evidence and the crop check can never disagree about a row.
        // domOrder stays the row's index among ALL rendered rows, so a ranked row maps back to its element.
        const reads = rowElements.map((row, domOrder) => ({ read: readCampaignRow(row, table), domOrder })).filter(({ read }) => read.realCampaignRow);
        const parsedRows: CampaignRow[] = reads.map(({ read, domOrder }) => ({ name: read.campaignName, status: read.rawStatus, type: read.campaignType === "sms" ? "SMS" : read.campaignType === "email" ? "Email" : null, sendDate: read.rawSendDate || null, openRate: read.openRate, clickRate: read.clickRate, placedOrderValue: read.placedOrder ? read.placedOrder.amount : null, domOrder }));
        const visibleEligible = parsedRows.filter((_row, index) => rejectionOf(reads[index]!.read) === null);
        const ranked = rankEligibleCampaigns(visibleEligible, request.desiredCount);
        const rankingRows = reads.slice(0, 25).map(({ read }) => rowDiagnostic(read));
        const displayOf = new Map(reads.map(({ read, domOrder }) => [domOrder, read.placedOrder ? read.placedOrder.display : null] as const));
        return { table, rowElements, visibleEligible, ranked, rankingRows, displayOf, fingerprint: JSON.stringify([visibleEligible.length, ranked.map(rowFingerprint)]) };
      };
      // Without Klaviyo's sort, every row must be loaded: scroll to the last row until the count stops growing
      // (Klaviyo may load more rows on scroll), then restore the original scroll positions exactly.
      const scrollers = (() => { const list: Array<{ node: Element | null; top: number }> = [{ node: null, top: window.scrollY }]; for (let node = readyTable.table.parentElement; node; node = node.parentElement) if (node.scrollHeight > node.clientHeight + 1) list.push({ node, top: node.scrollTop }); return list; })();
      const restoreScroll = async () => { for (const { node, top } of scrollers) { try { if (node) node.scrollTop = top; else window.scrollTo(window.scrollX, top); } catch { /* a view without scrolling support stays as it is */ } } await nextFrames(); };
      const completeness: Record<string, unknown> = { required: rankingMethod === "complete-result-set", rowsBefore: renderedRows(readyTable.table).length, scrolls: 0 };
      if (rankingMethod === "complete-result-set") {
        let count = renderedRows(readyTable.table).length; let settled = false;
        for (let scroll = 0; scroll < 6; scroll += 1) {
          const table = resolveTable(); const rows = table ? renderedRows(table.table) : [];
          (rows[rows.length - 1] as HTMLElement | undefined)?.scrollIntoView?.({ block: "end", inline: "nearest", behavior: "auto" });
          completeness.scrolls = scroll + 1;
          await pause(800); await waitUntil(() => !loading(), 5_000);
          const next = resolveTable(); const after = next ? renderedRows(next.table).length : 0;
          if (after === count) { settled = true; break; }
          count = after;
        }
        Object.assign(completeness, { rowsAfter: count, settled, loadingAtEnd: loading() });
        await restoreScroll();
        if (!settled) return failure("TOP_CAMPAIGNS_INCOMPLETE_RESULT_SET", "The Campaigns list kept loading more rows, so the complete August result set could not be proven.", { sort: sortDiagnostics, completeness });
      }
      // Stability: the eligible set and ranking must read identically twice in a row, 500 ms apart.
      let reading = readRows(); let stableReads = 0;
      const stabilityDeadline = Math.min(Date.now() + 20_000, overallDeadline);
      while (stableReads < 1 && Date.now() < stabilityDeadline) {
        await pause(500);
        const next = readRows();
        stableReads = next && reading && next.fingerprint === reading.fingerprint && !loading() ? stableReads + 1 : 0;
        reading = next;
      }
      if (!reading || stableReads < 1) return failure("TOP_CAMPAIGNS_UNSTABLE", "Campaign ranking did not stabilize while the Campaigns table finished loading.", readinessDiagnostics());
      const { rowElements, visibleEligible } = reading;
      const selected = reading.table;
      // Completeness is proven only for a fully rendered single page or a native sort
      // view that explicitly exposes no next/page continuation. We refuse an unseen page.
      // Only real pager evidence counts: a short control named exactly Next/Next page (or a page number), or an
      // "x–y of N" / "Page n of N" count. Prose that merely contains "next" (suggestion cards) is not a pager.
      const pagerName = (node: Element) => normalize(node.getAttribute("aria-label") || text(node));
      const pagerControls = Array.from(document.querySelectorAll("button,[role=button],a,[role=link]")).filter(visible).filter((node) => /^(?:next|next page|go to next page|›|»|page \d+|\d{1,3})$/i.test(pagerName(node)));
      const enabledNext = pagerControls.filter((node) => /^(?:next|next page|go to next page|›|»)$/i.test(pagerName(node)) && !(node as HTMLButtonElement).disabled && node.getAttribute("aria-disabled") !== "true");
      const pageNumbers = pagerControls.map(pagerName).filter((value) => /^(?:page )?\d{1,3}$/i.test(value)).map((value) => Number(value.replace(/\D/g, "")));
      const counts = Array.from(document.querySelectorAll("span,p,div,[role=status]")).filter((node) => node.children.length === 0 && visible(node)).map(text).filter((value) => value.length <= 40 && /\bof\s+\d/i.test(value));
      const countShowsMore = counts.some((value) => { const range = value.match(/(\d+)\s*[–-]\s*(\d+)\s+of\s+(\d+)/i); const pages = value.match(/page\s+\d+\s+of\s+(\d+)/i); return range ? Number(range[3]) > Number(range[2]) : pages ? Number(pages[1]) > 1 : false; });
      const pagination = { nextControls: enabledNext.map(pagerName), pageNumbers, counts: counts.slice(0, 4), rankingMethod, eligibleRowCount: visibleEligible.length, renderedRowCount: rowElements.length };
      const morePages = enabledNext.length > 0 || pageNumbers.some((value) => value > 1) || countShowsMore;
      if (morePages && !(rankingMethod === "klaviyo-native-sort" && visibleEligible.length >= request.desiredCount)) return failure("TOP_CAMPAIGNS_INCOMPLETE_RESULT_SET", "The Campaigns result set has additional pages and no proven complete Top Campaigns result set.", { pagination, sort: sortDiagnostics, completeness });
      const initial = reading.ranked;
      if (!initial.length) {
        // NO_DATA only when every real row is genuinely not Sent or shows no Placed Order value. Visible rows that
        // could not be read (unparsed value, missing/unparsed/out-of-period send date) are a typed, retryable read
        // failure naming each row — never "no data".
        const rankingRows = reading.rankingRows;
        const reasons = rankingRows.reduce<Record<string, number>>((counts, row) => { const reason = row.rejectionReason ?? "qualifying"; counts[reason] = (counts[reason] ?? 0) + 1; return counts; }, {});
        const summary = Object.entries(reasons).map(([reason, count]) => `${reason} ×${count}`).join(", ") || "no campaign rows";
        const genuine = rankingRows.every((row) => row.rejectionReason === "status-not-sent" || row.rejectionReason === "no-placed-order-value");
        failureReason = genuine ? "NO_QUALIFYING_CAMPAIGNS" : "ROWS_UNREADABLE";
        if (genuine) return failure("TOP_CAMPAIGNS_NO_DATA", `No Sent campaigns with a visible Placed Order value were found for the selected report period (${rankingRows.length} campaign rows: ${summary}).`, { rankingRows, sort: sortDiagnostics });
        return failure("TOP_CAMPAIGNS_ROWS_UNREADABLE", `${rankingRows.length} visible campaign rows were read, but none could be ranked (${summary}): ${rankingRows.slice(0, 4).map((row) => `${row.campaignName || "(no name)"} → ${row.rejectionReason} (Placed Order "${row.rawPlacedOrder}", send date "${row.rawSendDate}")`).join("; ")}.`, { rankingRows, sort: sortDiagnostics });
      }
      const targetRows = rowElements.filter((_row, index) => initial.some((candidate) => candidate.domOrder === index));
      if (targetRows.length !== initial.length) return failure("TOP_CAMPAIGNS_ROWS_NOT_VISIBLE", "The ranked Campaigns rows could not all be represented in a real Klaviyo table view.");
      const rects = targetRows.map(boxOf); const tableRect = selected.table.getBoundingClientRect();
      // The crop shows every rendered row from the table top through the last ranked row, so those rows must be
      // exactly the ranked Sent campaigns, contiguous from the top. Anything else fails before any screenshot.
      // Table rows paint in DOM order, so the crop holds every data row up to the last ranked one.
      const lastRanked = Math.max(...targetRows.map((row) => rowElements.indexOf(row)));
      // Every real campaign row in the crop must be Sent; structural rows (spacers, expansion children) carry no campaign.
      const shownReads = rowElements.slice(0, lastRanked + 1).map((row) => readCampaignRow(row, selected)).filter((read) => read.realCampaignRow);
      const shownRows = shownReads.map((read) => read.row);
      const nonSent = shownReads.filter((read) => !isSentStatus(read.rawStatus));
      if (nonSent.length) return failure("TOP_CAMPAIGNS_NON_SENT_ROW_IN_VIEW", "A campaign that is not Sent would be visible in the Top Campaigns crop.", { statuses: nonSent.map((read) => read.rawStatus).slice(0, 5), rows: nonSent.slice(0, 5).map(rowDiagnostic), statusFilter });
      const shownValues = shownReads.map((read) => read.placedOrder ? read.placedOrder.amount : Number.NaN);
      const shownDescending = shownValues.every((value, index) => Number.isFinite(value) && (index === 0 || value <= shownValues[index - 1]!));
      if (!shownDescending || shownRows.length !== targetRows.length || shownRows.some((row, index) => row !== targetRows[index])) return failure("TOP_CAMPAIGNS_SORT_UNPROVEN", "The top-ranked Sent campaigns are not the first rows Klaviyo renders, so a contiguous crop would show other campaigns.", { sort: sortDiagnostics });
      // Final handshake, immediately before the crop is measured: month, Status = Sent and the account are re-read from
      // the fresh page (a brief re-render is waited out, never accepted from a stale read).
      if (!await waitUntil(provenPeriod, 5_000)) { failureReason = "WRONG_MONTH_REMAINED"; return failure("REPORT_PERIOD_NOT_CONFIRMED", "The Campaigns date filter no longer showed the report month when the capture was prepared."); }
      const statusStillProven = () => onlySent() && !loading() && (statusProof !== "status-chip-names-sent" || chipNamesSent(statusControl() ? text(statusControl()!) : null));
      if (!await waitUntil(statusStillProven, 5_000)) { failureReason = "FILTER_REVERTED"; return statusFailure("TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", "The Status filter no longer showed Sent-only campaigns when the capture was prepared."); }
      if (!accountLabels().some((value) => key(value).includes(expectedAccount))) { failureReason = "ACCOUNT_CHANGED"; return failure("CAMPAIGNS_ACCOUNT_UNPROVEN", "The Klaviyo account changed while the Campaigns capture was prepared.", { expectedClient: request.clientName, accountCandidates: accountLabels().slice(0, 10) }); }
      const metricControls = controlBy(/conversion metric|placed order/i);
      const evidenceControls = [dateFilter(), statusControl(), ...metricControls].filter((node): node is Element => Boolean(node)).map(boxOf).filter((rect) => rect.width > 1 && rect.height > 1);
      const top = Math.min(tableRect.top, ...rects.map((rect) => rect.top), ...evidenceControls.map((rect) => rect.top)); const bottom = Math.max(...rects.map((rect) => rect.bottom));
      if (!(bottom > top) || tableRect.width < 20) return failure("TARGET_LAYOUT_NOT_STABLE", "The Campaigns table crop bounds were invalid.");
      // The visible-tab capture holds only the viewport: every selected row (and the filter controls) must lie inside it.
      if (top < 0 || bottom > window.innerHeight) return failure("TOP_CAMPAIGNS_ROWS_NOT_VISIBLE", `All ${initial.length} ranked Campaigns rows and their filters must be fully visible before the capture.`, { top: Math.round(top), bottom: Math.round(bottom), viewportHeight: window.innerHeight });
      return { ok: true, sourceUrl: `${location.origin}${location.pathname}`, observedPeriod: { ...request.period }, evidence: { accountIdentity, clientTimezone: request.clientTimezone, visibleMetricLabel, rankingMethod, eligibleRowCount: visibleEligible.length, includedRowCount: initial.length, rows: initial.map(({ domOrder: _domOrder, placedOrderValue, ...row }) => ({ ...row, status: "Sent", sendDate: campaignSendDay(row.sendDate, request.clientTimezone, request.period), placedOrderValue: placedOrderValue! })) }, targetRect: { x: tableRect.left, y: top, width: tableRect.width, height: bottom - top, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, availableRowCount: visibleEligible.length, includedRowCount: initial.length, periodProof: { ...periodProof }, ranking: { sort: sortDiagnostics, completeness, pagination, rankingRows: reading.rankingRows, placedOrderDisplay: initial.map((row) => reading!.displayOf.get(row.domOrder) ?? null), readiness: (() => { try { return { ...readinessSnapshot(), finalFailureReason: null }; } catch { return null; } })() } } };
    })();
    return JSON.parse(JSON.stringify(result)) as CampaignsAdapterResult;
  } catch (error) {
    return { ok: false, code: "KLAVIYO_PAGE_ADAPTER_ERROR", message: `The Klaviyo page helper failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500), diagnostics: { failureStage: "UNCAUGHT_EXCEPTION", errorName: error instanceof Error ? error.name : typeof error, stack: (error instanceof Error && error.stack ? error.stack : "").split("\n").slice(0, 8).join("\n").slice(0, 2_000), currentUrl: `${location.origin}${location.pathname}` } };
  }
}

function scoreHeaders(headers: readonly string[]): number { return headers.reduce((score, header) => score + (/campaign|status|type|send|open rate|click rate|placed order/i.test(header) ? 1 : 0), 0); }
function rowFingerprint(row: CampaignRow): string { return `${row.name}\u0000${row.type}\u0000${row.status}\u0000${row.sendDate}\u0000${row.placedOrderValue}`; }
function nextFrames(): Promise<void> { return new Promise((resolve) => { const fallback = window.setTimeout(resolve, 150); requestAnimationFrame(() => requestAnimationFrame(() => { window.clearTimeout(fallback); resolve(); })); }); }
/**
 * Klaviyo renders campaign send times as wall-clock time in the account
 * timezone, so the displayed calendar date is the client-local day and is read
 * directly. Only text that names an explicit zone/offset is an instant, and its
 * day is resolved in the client timezone. Browser/machine timezone and the UTC
 * day are never used. Numeric dates follow Klaviyo's US MM/DD/YYYY format.
 */
/**
 * A year-less Klaviyo send date ("Dec 11, 9:00 AM") is placed ONLY by the report period: the candidate years are the
 * period's own years (never today's, the browser's or the server's), and the date is accepted only when exactly one
 * candidate puts it inside periodStart..periodEnd. No fit → "outside-period"; more than one → "ambiguous"; both are
 * rejected (ROWS_UNREADABLE upstream), never guessed into range. Cross-year weeks resolve per date (Dec 30 → 2026, Jan 2 → 2027).
 */
export function placeYearlessSendDay(value: string | null | undefined, period: Pick<ReportPeriod, "startDate" | "endDate">): { outcome: "placed"; day: string } | { outcome: "outside-period" | "ambiguous" | "not-yearless" } {
  const dayText = (value ?? "").replace(/\s+/g, " ").trim();
  const monthNames = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
  const found = dayText.match(new RegExp(`^(?:[a-z]+,?\\s+)?(${monthNames})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!,?\\s*\\d{4})`, "i"));
  if (!found || /\b\d{4}\b/.test(dayText)) return { outcome: "not-yearless" };
  const month = monthNames.split("|").indexOf(found[1]!.toLowerCase()) + 1; const dayOfMonth = Number(found[2]);
  const years: number[] = [];
  for (let year = Number(period.startDate.slice(0, 4)); year <= Number(period.endDate.slice(0, 4)); year += 1) years.push(year);
  const inside = years.map((year) => { const date = new Date(Date.UTC(year, month - 1, dayOfMonth)); return date.getUTCMonth() === month - 1 && date.getUTCDate() === dayOfMonth ? date.toISOString().slice(0, 10) : null; })
    .filter((day): day is string => day !== null && day >= period.startDate && day <= period.endDate);
  return inside.length === 1 ? { outcome: "placed", day: inside[0]! } : inside.length > 1 ? { outcome: "ambiguous" } : { outcome: "outside-period" };
}
export function campaignSendDay(value: string | null, timeZone: string, period?: Pick<ReportPeriod, "startDate" | "endDate">): string | null {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const calendarDay = (year: number, month: number, day: number): string | null => {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
  };
  if (/\b\d{4}\b/.test(text) && /\dZ\b|\b(?:UTC|GMT|[ECMP][SD]T)\b|[+-]\d{2}:?\d{2}$/.test(text)) {
    const instant = Date.parse(text);
    if (!Number.isFinite(instant)) return null;
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
      const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
      return calendarDay(part("year"), part("month"), part("day"));
    } catch { return null; }
  }
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const months = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
  const monthFirst = text.match(new RegExp(`\\b(${months})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "i"));
  const dayFirst = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})[a-z]*\\.?,?\\s+(\\d{4})\\b`, "i"));
  const named = monthFirst ? { month: monthFirst[1]!, day: monthFirst[2]!, year: monthFirst[3]! } : dayFirst ? { month: dayFirst[2]!, day: dayFirst[1]!, year: dayFirst[3]! } : null;
  if (named) return calendarDay(Number(named.year), months.split("|").indexOf(named.month.toLowerCase()) + 1, Number(named.day));
  // Year-less dates: placed only by the report period (see placeYearlessSendDay).
  if (period) { const placed = placeYearlessSendDay(text, period); if (placed.outcome === "placed") return placed.day; }
  const numeric = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  return numeric ? calendarDay(Number(numeric[3]), Number(numeric[1]), Number(numeric[2])) : null;
}
export function isDateInRange(value: string | null, period: Pick<ReportPeriod, "startDate" | "endDate">, timeZone: string): boolean { const day = campaignSendDay(value, timeZone, period); return day !== null && day >= period.startDate && day <= period.endDate; }
