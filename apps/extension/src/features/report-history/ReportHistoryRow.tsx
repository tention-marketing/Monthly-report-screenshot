import type { ReactNode } from "react";
import type { ReportDraft } from "@tention/report-schema";
import { deleteQuestion } from "./report-history.js";

/**
 * One report row: its title, status, Open Report and Delete. Delete takes two deliberate clicks: Delete turns this row
 * (and only this row) into "Delete …? [Cancel] [Confirm Delete]". No typed confirmation, no separate page.
 */
export function ReportHistoryRow({ report, title, details, confirming, busy, onOpen, onDelete, onCancel, onConfirm }: {
  report: ReportDraft; title: ReactNode; details: ReactNode; confirming: boolean; busy: boolean;
  onOpen(): void; onDelete(): void; onCancel(): void; onConfirm(): void;
}) {
  const question = deleteQuestion(report);
  return <li className={confirming ? "confirming-delete" : undefined} data-report-id={report.id}>
    <div className="recent-report">{title}{details}</div>
    {confirming
      ? <div className="inline-delete-confirmation" role="group" aria-label={question}>
        <strong>{question}</strong>
        <div className="recent-actions"><button autoFocus disabled={busy} onClick={onCancel}>Cancel</button><button className="danger-solid" disabled={busy} onClick={onConfirm}>{busy ? "Deleting…" : "Confirm Delete"}</button></div>
      </div>
      : <div className="recent-actions"><button onClick={onOpen}>Open Report</button><button className="danger" aria-label={question.replace(/\?$/, "")} disabled={busy} onClick={onDelete}>Delete</button></div>}
  </li>;
}
