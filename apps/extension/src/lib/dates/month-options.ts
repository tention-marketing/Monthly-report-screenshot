import {
  getCalendarDateInTimeZone, getMostRecentlyCompletedDay, getPreviousMonth, getReportPeriod, isCompletedMonthAtInstant, resolveWeekEnding,
} from "@tention/report-core";
import { formatWeeklyRange, type ReportDraft, type ReportMonth, type ReportPeriod } from "@tention/report-schema";

export interface MonthOption { month: ReportMonth; value: string; label: string; period: ReportPeriod }

export function getCompletedMonthOptions(now: Date, timeZone: string, count = 24): MonthOption[] {
  if (!Number.isInteger(count) || count <= 0) throw new Error("count must be a positive integer");
  const localDate = getCalendarDateInTimeZone(now, timeZone);
  let month = getPreviousMonth({ year: localDate.year, month: localDate.month });
  const options: MonthOption[] = [];
  for (let index = 0; index < count; index += 1) {
    options.push({ month, value: toMonthValue(month), label: formatReportMonth(month), period: getReportPeriod(month) });
    month = getPreviousMonth(month);
  }
  return options;
}

export function normalizeSelectedMonth(selected: ReportMonth | null, options: readonly MonthOption[]): ReportMonth | null {
  if (options.length === 0) return null;
  if (selected && options.some(({ month }) => sameMonth(month, selected))) return selected;
  return options[0]?.month ?? null;
}

export function isMonthCompletedForTimeZone(month: ReportMonth, now: Date, timeZone: string): boolean {
  return isCompletedMonthAtInstant(month, now, timeZone);
}

export function toMonthValue(month: ReportMonth): string {
  return `${month.year}-${String(month.month).padStart(2, "0")}`;
}

export function parseMonthValue(value: string): ReportMonth {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) throw new Error("Expected YYYY-MM month value");
  return { year: Number(match[1]), month: Number(match[2]) };
}

export function formatReportMonth(month: ReportMonth): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(Date.UTC(month.year, month.month - 1, 1)));
}

export function formatCalendarRange(startDate: string, endDate: string, includeYear = true): string {
  const start = calendarParts(startDate);
  const end = calendarParts(endDate);
  const formatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: includeYear ? "numeric" : undefined, timeZone: "UTC" });
  return `${formatter.format(start)} – ${formatter.format(end)}`;
}

function calendarParts(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day));
}
function sameMonth(left: ReportMonth, right: ReportMonth): boolean { return left.year === right.year && left.month === right.month; }

// ---------------------------------------------------------------------------------------------------------------------
// Report labels by type: a monthly report is named by its month, a weekly report by its exact week. A weekly report's
// stored month is only a storage bucket and is never shown.
// ---------------------------------------------------------------------------------------------------------------------
type LabelledReport = Pick<ReportDraft, "reportMonth" | "period"> & Partial<Pick<ReportDraft, "reportType">>;
export function isWeeklyReport(report: Partial<Pick<ReportDraft, "reportType">>): boolean { return report.reportType === "weekly"; }
/** "November 2026" for a monthly report; "Dec 7 – Dec 13, 2026" for a weekly report. */
export function formatReportPeriodTitle(report: LabelledReport): string {
  // Weekly history and headings name the exact week ("Dec 1–7, 2026"), never the month bucket.
  return isWeeklyReport(report) ? formatWeeklyRange(report.period.startDate, report.period.endDate, "short") : formatReportMonth(report.reportMonth);
}
export function reportTypeLabel(report: Partial<Pick<ReportDraft, "reportType">>): "Monthly" | "Weekly" { return isWeeklyReport(report) ? "Weekly" : "Monthly"; }

/** Weekly Week Ending bounds in the client's timezone: the latest selectable day (yesterday there) is also the default. */
export function getWeekEndingBounds(now: Date, timeZone: string): { latestWeekEnding: string; defaultWeekEnding: string } {
  const latestWeekEnding = getMostRecentlyCompletedDay(now, timeZone);
  return { latestWeekEnding, defaultWeekEnding: latestWeekEnding };
}
/**
 * The seven days ending on the chosen Week Ending (and the previous seven days), or why it cannot be reported: a future
 * date or the client's current, still in-progress day is refused. "Today" is the client's, never the browser's.
 */
export function previewWeekEnding(weekEnding: string, now: Date, timeZone: string): { ok: true; period: ReportPeriod } | { ok: false; message: string } {
  const resolved = resolveWeekEnding(weekEnding, now, timeZone);
  if (resolved.ok) return { ok: true, period: resolved.period };
  if (resolved.code === "WEEK_ENDING_NOT_COMPLETED" && resolved.latestWeekEnding) return { ok: false, message: `Week Ending must be a completed day in the client's timezone (${timeZone}). The latest you can choose is ${formatCalendarRange(resolved.latestWeekEnding, resolved.latestWeekEnding).split(" – ")[0]}.` };
  return { ok: false, message: resolved.message };
}
