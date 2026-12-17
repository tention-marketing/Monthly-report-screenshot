import type { ReportDraft } from "@tention/report-schema";
import { formatReportMonth, formatReportPeriodTitle, isWeeklyReport } from "../../lib/dates/month-options.js";

/** A client's report history, split by type. Every report is kept: nothing is dropped, capped or merged. */
export interface ClientReportGroups { monthly: ReportDraft[]; weekly: ReportDraft[] }

/**
 * Only the reports of this client (by stable client ID, never by name), Monthly and Weekly kept apart, newest period
 * first. Ties (never expected: one report per client + period) fall back to the newest update, then the id.
 */
export function groupClientReports(reports: readonly ReportDraft[], clientId: string): ClientReportGroups {
  const mine = reports.filter((report) => report.client.id === clientId);
  const tie = (left: ReportDraft, right: ReportDraft) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id);
  return {
    monthly: mine.filter((report) => !isWeeklyReport(report))
      .sort((left, right) => right.reportMonth.year - left.reportMonth.year || right.reportMonth.month - left.reportMonth.month || tie(left, right)),
    weekly: mine.filter(isWeeklyReport)
      .sort((left, right) => right.period.startDate.localeCompare(left.period.startDate) || right.period.endDate.localeCompare(left.period.endDate) || tie(left, right)),
  };
}

/** Row title: the month for Monthly, the exact week ("Dec 10–16, 2026") for Weekly — never a month bucket. */
export function reportRowTitle(report: ReportDraft): string { return formatReportPeriodTitle(report); }

/** Identity shown in the inline confirmation, so the right report is deleted. */
export function deleteQuestion(report: ReportDraft): string {
  return isWeeklyReport(report) ? `Delete Weekly ${formatReportPeriodTitle(report)}?` : `Delete ${formatReportMonth(report.reportMonth)} Monthly report?`;
}

export function deletedNotice(report: ReportDraft, driveFilesRetained = 0): string {
  const label = isWeeklyReport(report) ? `Weekly ${formatReportPeriodTitle(report)}` : `${formatReportMonth(report.reportMonth)} Monthly`;
  return `${label} report deleted.${driveFilesRetained ? " Drive files were not deleted." : ""}`;
}

export const DELETE_BLOCKED_GENERATING = "This report is currently generating. Try again after generation finishes. Nothing was deleted.";

/** A delete failure as a short, specific message; the report is never partly deleted. */
export function deleteFailureMessage(report: ReportDraft, code: string): string {
  const label = isWeeklyReport(report) ? `Weekly ${formatReportPeriodTitle(report)}` : `${formatReportMonth(report.reportMonth)} Monthly`;
  return code === "REPORT_DELETE_BLOCKED_GENERATING" || code === "REPORT_GENERATING" || code === "REPORT_BUSY" ? DELETE_BLOCKED_GENERATING
    : code === "REPORT_NOT_FOUND" ? `${label} report no longer exists.`
      : code === "REPORT_CLIENT_MISMATCH" ? "This report belongs to another client and was not deleted."
        : code === "REPORT_VERSION_CONFLICT" ? `${label} report changed while you were confirming. Nothing was deleted; try again.`
          : `${label} report could not be deleted.`;
}

export function reportStatusLabel(status: ReportDraft["status"]): string {
  return status === "generated" ? "Generated" : status === "auto_validated" ? "Validated" : status === "failed" ? "Failed" : status === "generating" ? "Generating" : "In progress";
}

/** Rows shown before "Show more" in one group; every report stays reachable. */
export const HISTORY_PAGE = 20;
