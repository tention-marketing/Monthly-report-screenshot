import { getReportPeriod, resolveWeeklyReportPeriod, weeklyBucketMonth } from "@tention/report-core";
import { reportTypeOf, type CapturedReportPeriod, type ReportDraft, type ReportMonth } from "@tention/report-schema";
import { driveFileName, driveMonthFolderName, googleDocName, weeklyDriveFolderPath, weeklyFileLabel, weeklyPeriodFolderName, WEEKLY_ROOT_FOLDER } from "../delivery/google-drive-delivery.js";

export class ReportMonthMismatchError extends Error {
  /** REPORT_MONTH_MISMATCH for monthly reports (unchanged), REPORT_PERIOD_MISMATCH for weekly reports. */
  readonly code: "REPORT_MONTH_MISMATCH" | "REPORT_PERIOD_MISMATCH";
  constructor(readonly mismatches: string[], subject: "report month" | "reporting week" = "report month") {
    super(`The ${subject} is inconsistent: ${mismatches.join("; ")}. Nothing was generated, uploaded or synced.`);
    this.code = subject === "report month" ? "REPORT_MONTH_MISMATCH" : "REPORT_PERIOD_MISMATCH";
    this.name = "ReportMonthMismatchError";
  }
}

/** The canonical final PDF download name; its month is checked against the report like every other name. */
export function finalPdfFilename(draft: Pick<ReportDraft, "client" | "reportMonth"> & Partial<Pick<ReportDraft, "reportType" | "period">>): string {
  const name = draft.client.name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "Client";
  if (reportTypeOf(draft) === "weekly" && draft.period) return `${name}-Weekly-Report-${draft.period.startDate}-to-${draft.period.endDate}.pdf`;
  return `${name}-${driveMonthFolderName(draft.reportMonth.month)}-${draft.reportMonth.year}-Monthly-Report.pdf`;
}

/**
 * Fails closed before final generation or any Drive/Doc write unless every place the month appears agrees: the month
 * the user saw in the panel, the stored report month and periods, every screenshot, the PDF filename, the Drive
 * year/month folders and file name, and the Google Doc title.
 */
export function assertReportMonthConsistent(draft: ReportDraft, displayedMonth?: ReportMonth): void {
  const month = draft.reportMonth;
  const monthName = driveMonthFolderName(month.month);
  const label = `${monthName} ${month.year}`;
  const mismatches: string[] = [];
  if (displayedMonth && (displayedMonth.year !== month.year || displayedMonth.month !== month.month)) mismatches.push(`the panel shows ${displayedMonth.year}-${String(displayedMonth.month).padStart(2, "0")} but the report is ${label}`);
  const period = getReportPeriod(month);
  if (draft.period.startDate !== period.startDate || draft.period.endDate !== period.endDate || draft.period.previousStartDate !== period.previousStartDate || draft.period.previousEndDate !== period.previousEndDate) mismatches.push(`the stored reporting periods do not match ${label}`);
  for (const screenshot of draft.screenshots) {
    if (screenshot.reportMonth.year !== month.year || screenshot.reportMonth.month !== month.month) mismatches.push(`the ${screenshot.type} screenshot belongs to ${screenshot.reportMonth.year}-${String(screenshot.reportMonth.month).padStart(2, "0")}`);
    if (screenshot.clientId !== draft.client.id) mismatches.push(`the ${screenshot.type} screenshot belongs to another client`);
  }
  if (!finalPdfFilename(draft).endsWith(`-${monthName}-${month.year}-Monthly-Report.pdf`)) mismatches.push("the PDF filename does not name the report month");
  if (!driveFileName(draft).endsWith(` - ${label}.pdf`)) mismatches.push("the Drive PDF name does not name the report month");
  if (!googleDocName(draft).endsWith(` - ${label}`)) mismatches.push("the Google Doc title does not name the report month");
  if (monthName !== new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(`${period.startDate}T12:00:00Z`))) mismatches.push("the Drive month folder does not match the reporting period");
  if (mismatches.length) throw new ReportMonthMismatchError(mismatches);
}

/**
 * The weekly counterpart of assertReportMonthConsistent: before generation or any Drive/Doc write, every place the week
 * appears must agree — the week the user saw in the panel, the stored seven-day period and its previous seven days, the
 * start-month bucket, every screenshot's client and exact week, the PDF file name, the Drive folders and file name, and
 * the Google Doc title. Fails closed; nothing is generated, uploaded or synced otherwise.
 */
export function assertWeeklyReportConsistent(draft: ReportDraft, displayedPeriod?: CapturedReportPeriod): void {
  const period = draft.period;
  const label = `${period.startDate} to ${period.endDate}`;
  const mismatches: string[] = [];
  if (reportTypeOf(draft) !== "weekly") mismatches.push("the report is not a weekly report");
  if (displayedPeriod && (displayedPeriod.startDate !== period.startDate || displayedPeriod.endDate !== period.endDate)) mismatches.push(`the panel shows ${displayedPeriod.startDate} to ${displayedPeriod.endDate} but the report is ${label}`);
  const resolved = resolveWeeklyReportPeriod(period.startDate, period.endDate);
  if (!resolved.ok || JSON.stringify(resolved.period) !== JSON.stringify(period)) mismatches.push(`the stored period ${label} is not seven days with the previous seven days as comparison`);
  const bucket = resolved.ok ? weeklyBucketMonth(period.startDate) : null;
  if (!bucket || bucket.year !== draft.reportMonth.year || bucket.month !== draft.reportMonth.month) mismatches.push("the stored start month does not match the week");
  for (const screenshot of draft.screenshots) {
    if (screenshot.reportPeriod?.startDate !== period.startDate || screenshot.reportPeriod?.endDate !== period.endDate) mismatches.push(`the ${screenshot.type} screenshot belongs to another week`);
    if (screenshot.clientId !== draft.client.id) mismatches.push(`the ${screenshot.type} screenshot belongs to another client`);
  }
  const fileLabel = weeklyFileLabel(period.startDate, period.endDate);
  if (!finalPdfFilename(draft).endsWith(`-Weekly-Report-${period.startDate}-to-${period.endDate}.pdf`)) mismatches.push("the PDF filename does not name the week");
  if (!driveFileName(draft).endsWith(` - Weekly Report - ${fileLabel}.pdf`)) mismatches.push("the Drive PDF name does not name the week");
  if (!googleDocName(draft).endsWith(` - Weekly Report - ${fileLabel}`)) mismatches.push("the Google Doc title does not name the week");
  const folders = weeklyDriveFolderPath(draft);
  if (folders[0] !== WEEKLY_ROOT_FOLDER || folders[1] !== period.startDate.slice(0, 4) || folders[2] !== weeklyPeriodFolderName(period.startDate, period.endDate)) mismatches.push("the Drive weekly folders do not match the reporting week");
  if (mismatches.length) throw new ReportMonthMismatchError(mismatches, "reporting week");
}

/** Dispatches to the monthly or weekly consistency check; a monthly report is checked exactly as before. */
export function assertReportPeriodConsistent(draft: ReportDraft, displayed: { reportMonth?: ReportMonth | undefined; period?: CapturedReportPeriod | undefined } = {}): void {
  if (reportTypeOf(draft) === "weekly") {
    if (displayed.reportMonth && !displayed.period) throw new ReportMonthMismatchError(["the panel sent a report month for a weekly report"], "reporting week");
    return assertWeeklyReportConsistent(draft, displayed.period);
  }
  if (displayed.period) throw new ReportMonthMismatchError(["the panel sent a weekly period for a monthly report"]);
  return assertReportMonthConsistent(draft, displayed.reportMonth);
}
