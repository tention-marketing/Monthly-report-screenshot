import { isValidIanaTimeZone, reportMonthSchema, type ReportMonth, type ReportPeriod } from "@tention/report-schema";

export const TOP_CAMPAIGN_COUNT = 3;
export const TOP_FLOW_COUNT = 5;

export interface CalendarDate { year: number; month: number; day: number }

function validated(month: ReportMonth): ReportMonth {
  return reportMonthSchema.parse(month);
}

function formatDate(year: number, month: number, day: number): string {
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

export function getMonthStart(month: ReportMonth): string {
  const value = validated(month);
  return formatDate(value.year, value.month, 1);
}

export function getMonthEnd(month: ReportMonth): string {
  const value = validated(month);
  const lastDay = new Date(Date.UTC(value.year, value.month, 0)).getUTCDate();
  return formatDate(value.year, value.month, lastDay);
}

export function getPreviousMonth(month: ReportMonth): ReportMonth {
  const value = validated(month);
  return value.month === 1
    ? { year: value.year - 1, month: 12 }
    : { year: value.year, month: value.month - 1 };
}

export function getReportPeriod(month: ReportMonth): ReportPeriod {
  const value = validated(month);
  const previous = getPreviousMonth(value);
  return {
    startDate: getMonthStart(value),
    endDate: getMonthEnd(value),
    previousStartDate: getMonthStart(previous),
    previousEndDate: getMonthEnd(previous),
  };
}

export function getCalendarDateInTimeZone(instant: Date, timeZone: string): CalendarDate {
  if (Number.isNaN(instant.getTime())) throw new Error("instant must be a valid Date");
  if (!isValidIanaTimeZone(timeZone)) throw new Error("timeZone must be a valid IANA timezone");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
  }).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day") };
}

export function isCompletedMonthAtInstant(month: ReportMonth, instant: Date, timeZone: string): boolean {
  const local = getCalendarDateInTimeZone(instant, timeZone);
  return isCompletedMonth(month, formatDate(local.year, local.month, local.day));
}

export interface SelectTopItemsOptions<T> {
  items: readonly T[];
  score: (item: T) => number;
  stableId: (item: T) => string;
  limit: number;
}

export function selectTopItems<T>(options: SelectTopItemsOptions<T>): T[] {
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new Error("limit must be a positive integer");
  }
  const scored = options.items.map((item) => {
    const score = options.score(item);
    const stableId = options.stableId(item);
    if (!Number.isFinite(score)) throw new Error(`score for ${stableId} must be finite`);
    return { item, score, stableId };
  });
  return scored
    .sort((left, right) => right.score - left.score || left.stableId.localeCompare(right.stableId))
    .slice(0, options.limit)
    .map(({ item }) => item);
}

export function getMostRecentlyCompletedMonth(today: string): ReportMonth {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (!match) throw new Error("today must use YYYY-MM-DD format");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new Error("today must be a valid calendar date");
  }
  return getPreviousMonth({ year, month });
}

export function isCompletedMonth(month: ReportMonth, today: string): boolean {
  const value = validated(month);
  const latest = getMostRecentlyCompletedMonth(today);
  return value.year < latest.year || (value.year === latest.year && value.month <= latest.month);
}

// ---------------------------------------------------------------------------------------------------------------------
// Weekly reporting periods. A weekly report is exactly seven calendar days starting on any weekday; its comparison is
// the immediately preceding seven days. Dates are business calendar dates (YYYY-MM-DD), never instants, so no machine
// timezone can shift them; completion is judged in the client's IANA timezone like a monthly report.
// ---------------------------------------------------------------------------------------------------------------------

export const WEEKLY_PERIOD_DAYS = 7;

/** Parses a strict, real calendar date ("2026-02-30" is refused); throws otherwise. */
export function parseCalendarDate(value: string): CalendarDate {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error("date must use YYYY-MM-DD format");
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new Error("date must be a valid calendar date");
  }
  return { year, month, day };
}

export function isValidCalendarDate(value: string): boolean {
  try { parseCalendarDate(value); return true; } catch { return false; }
}

/** `value` shifted by whole calendar days (UTC arithmetic on a date with no time, so no DST effect). */
export function addCalendarDays(value: string, days: number): string {
  if (!Number.isInteger(days)) throw new Error("days must be an integer");
  const { year, month, day } = parseCalendarDate(value);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return formatDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

/** Inclusive number of calendar days from `start` to `end` (a seven-day week is 7). */
export function calendarDaysInclusive(start: string, end: string): number {
  const toUtc = (value: string) => { const date = parseCalendarDate(value); return Date.UTC(date.year, date.month - 1, date.day); };
  return Math.round((toUtc(end) - toUtc(start)) / 86_400_000) + 1;
}

/** The weekly period for any start date: start … start+6, compared with the seven days before it. */
export function getWeeklyReportPeriod(startDate: string): ReportPeriod {
  parseCalendarDate(startDate);
  return {
    startDate,
    endDate: addCalendarDays(startDate, WEEKLY_PERIOD_DAYS - 1),
    previousStartDate: addCalendarDays(startDate, -WEEKLY_PERIOD_DAYS),
    previousEndDate: addCalendarDays(startDate, -1),
  };
}

export type WeeklyPeriodInputError = "INVALID_START_DATE" | "INVALID_END_DATE" | "END_BEFORE_START" | "NOT_SEVEN_DAYS";
/**
 * Resolves a requested week. The end date is derived (start + 6); a supplied end date must equal it, so a week is never
 * silently stretched, shrunk, or turned into a rolling range.
 */
export function resolveWeeklyReportPeriod(startDate: string, endDate?: string | null): { ok: true; period: ReportPeriod } | { ok: false; code: WeeklyPeriodInputError; message: string } {
  if (!isValidCalendarDate(startDate)) return { ok: false, code: "INVALID_START_DATE", message: "The weekly start date must be a real calendar date (YYYY-MM-DD)." };
  const period = getWeeklyReportPeriod(startDate);
  if (endDate !== undefined && endDate !== null) {
    if (!isValidCalendarDate(endDate)) return { ok: false, code: "INVALID_END_DATE", message: "The weekly end date must be a real calendar date (YYYY-MM-DD)." };
    if (endDate < startDate) return { ok: false, code: "END_BEFORE_START", message: "The weekly end date is before its start date." };
    if (endDate !== period.endDate) return { ok: false, code: "NOT_SEVEN_DAYS", message: `A weekly report covers exactly ${WEEKLY_PERIOD_DAYS} days: ${startDate} to ${period.endDate}.` };
  }
  return { ok: true, period };
}

/**
 * A week is complete once its last day has ended in the client's timezone: the client's local date must be after the
 * end date. Dec 7–13 is complete from Dec 14 local time; on Dec 13 it is still in progress.
 */
export function isCompletedPeriodAtInstant(endDate: string, instant: Date, timeZone: string): boolean {
  parseCalendarDate(endDate);
  const local = getCalendarDateInTimeZone(instant, timeZone);
  return formatDate(local.year, local.month, local.day) > endDate;
}

/** The calendar month a weekly period starts in: a storage bucket only, never the report's period or label. */
export function weeklyBucketMonth(startDate: string): ReportMonth {
  const { year, month } = parseCalendarDate(startDate);
  return { year, month };
}

/** The most recent complete seven-day week ending yesterday in the client's timezone (the default weekly choice). */
export function getMostRecentlyCompletedWeekStart(instant: Date, timeZone: string): string {
  const local = getCalendarDateInTimeZone(instant, timeZone);
  return addCalendarDays(formatDate(local.year, local.month, local.day), -WEEKLY_PERIOD_DAYS);
}

// ---------------------------------------------------------------------------------------------------------------------
// Weekly reports are backward-looking: the user chooses the LAST completed day ("Week Ending") and the seven days
// ending on it are the report. period_end = week ending; period_start = end − 6; comparison = the seven days before.
// ---------------------------------------------------------------------------------------------------------------------

/** The seven days ending on `endDate` (inclusive), compared with the seven days immediately before them. */
export function getWeeklyReportPeriodEnding(endDate: string): ReportPeriod {
  parseCalendarDate(endDate);
  return getWeeklyReportPeriod(addCalendarDays(endDate, -(WEEKLY_PERIOD_DAYS - 1)));
}

/** The most recent calendar day that is fully over in the client's timezone (yesterday there), never browser or server time. */
export function getMostRecentlyCompletedDay(instant: Date, timeZone: string): string {
  const local = getCalendarDateInTimeZone(instant, timeZone);
  return addCalendarDays(formatDate(local.year, local.month, local.day), -1);
}

export type WeekEndingError = "INVALID_WEEK_ENDING" | "WEEK_ENDING_NOT_COMPLETED";
/**
 * Resolves a Week Ending date chosen at `instant` for a client in `timeZone`. A future date, or the client's current
 * (still in-progress) day, is refused: the latest allowed Week Ending is yesterday in the client's timezone.
 */
export function resolveWeekEnding(endDate: string, instant: Date, timeZone: string): { ok: true; period: ReportPeriod; latestWeekEnding: string } | { ok: false; code: WeekEndingError; message: string; latestWeekEnding: string | null } {
  let latestWeekEnding: string | null = null;
  try { latestWeekEnding = getMostRecentlyCompletedDay(instant, timeZone); } catch { /* invalid timezone reported below */ }
  if (!latestWeekEnding) return { ok: false, code: "INVALID_WEEK_ENDING", message: "The client's timezone is not valid.", latestWeekEnding };
  if (!isValidCalendarDate(endDate)) return { ok: false, code: "INVALID_WEEK_ENDING", message: "Week Ending must be a real calendar date (YYYY-MM-DD).", latestWeekEnding };
  if (endDate > latestWeekEnding) return { ok: false, code: "WEEK_ENDING_NOT_COMPLETED", message: `Week Ending must be a completed day in the client's timezone (${timeZone}); the latest is ${latestWeekEnding}.`, latestWeekEnding };
  return { ok: true, period: getWeeklyReportPeriodEnding(endDate), latestWeekEnding };
}
