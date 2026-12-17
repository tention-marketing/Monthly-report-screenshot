import { useState } from "react";
import type { ReportDraft } from "@tention/report-schema";
import { ReportHistoryRow } from "./ReportHistoryRow.js";
import { isWeeklyReport } from "../../lib/dates/month-options.js";
import { deletedNotice, deleteFailureMessage, DELETE_BLOCKED_GENERATING, groupClientReports, HISTORY_PAGE, reportRowTitle, reportStatusLabel } from "./report-history.js";

type Group = "monthly" | "weekly";
interface Message { group: Group; kind: "success" | "error"; text: string }

/**
 * A client's complete report history: every Monthly report, then every Weekly report, each group newest first with
 * its own count and empty state. Each row opens or deletes exactly one report (by id); at most one row is confirming a
 * delete at a time. Long groups show HISTORY_PAGE rows and "Show more" — every report stays reachable.
 *
 * The groups are derived from one report list, so later filters (search, year, status, type) can narrow `reports`
 * before grouping without changing this component.
 */
export function ClientReportHistory({ clientId, reports, onOpen, onDelete, onRemoved }: {
  clientId: string; reports: readonly ReportDraft[];
  onOpen(reportId: string): void;
  /** The backend Delete Report for this one report; resolves when it is gone, rejects with the API error. */
  onDelete(report: ReportDraft): Promise<{ driveFilesRetained?: number }>;
  /** Called after a confirmed delete (or a report found already gone), so the rest of the panel reconciles. */
  onRemoved(report: ReportDraft): void;
}) {
  const groups = groupClientReports(reports, clientId);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [shown, setShown] = useState<Record<Group, number>>({ monthly: HISTORY_PAGE, weekly: HISTORY_PAGE });
  const groupOf = (report: ReportDraft): Group => isWeeklyReport(report) ? "weekly" : "monthly";

  const requestDelete = (report: ReportDraft) => {
    if (busyId) return;
    if (report.status === "generating") { setConfirmingId(null); setMessage({ group: groupOf(report), kind: "error", text: DELETE_BLOCKED_GENERATING }); return; }
    setMessage(null); setConfirmingId(report.id);
  };
  const confirmDelete = async (report: ReportDraft) => {
    if (busyId) return;
    const group = groupOf(report);
    setBusyId(report.id); setMessage(null);
    try {
      const result = await onDelete(report);
      setConfirmingId(null);
      setMessage({ group, kind: "success", text: deletedNotice(report, result.driveFilesRetained ?? 0) });
      onRemoved(report);
    } catch (caught) {
      const code = caught instanceof Error && "code" in caught ? String((caught as { code: unknown }).code) : "";
      setConfirmingId(null);
      setMessage({ group, kind: "error", text: deleteFailureMessage(report, code) });
      if (code === "REPORT_NOT_FOUND") onRemoved(report);
    } finally { setBusyId(null); }
  };

  const section = (group: Group, heading: string, items: ReportDraft[], empty: string) => {
    const visible = items.slice(0, shown[group]);
    return <section className="card report-history-group" aria-label={heading}>
      <h2>{heading} <span className="report-count">({items.length})</span></h2>
      {message?.group === group && <p role={message.kind === "error" ? "alert" : "status"} className={`notice ${message.kind === "error" ? "error-notice" : "success-notice"}`}>{message.text}</p>}
      {items.length === 0 ? <p className="empty">{empty}</p> : <ul className="recent-list" aria-label={`${heading} list`}>{visible.map((report) =>
        <ReportHistoryRow key={report.id} report={report}
          title={<>{group === "weekly" && <span className="report-type-badge weekly">Weekly</span>}<strong>{reportRowTitle(report)}</strong></>}
          details={<span className={`report-status ${report.status}`}>{reportStatusLabel(report.status)}</span>}
          confirming={confirmingId === report.id} busy={busyId === report.id}
          onOpen={() => onOpen(report.id)} onDelete={() => requestDelete(report)}
          onCancel={() => setConfirmingId(null)} onConfirm={() => void confirmDelete(report)} />)}
      </ul>}
      {items.length > visible.length && <button className="text-button" onClick={() => setShown((current) => ({ ...current, [group]: current[group] + HISTORY_PAGE }))}>Show more ({items.length - visible.length} more)</button>}
    </section>;
  };

  return <>
    {section("monthly", "Monthly Reports", groups.monthly, "No monthly reports yet.")}
    {section("weekly", "Weekly Reports", groups.weekly, "No weekly reports yet.")}
  </>;
}
