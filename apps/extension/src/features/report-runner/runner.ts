import { automaticRunSectionsFor, type ReportDraft } from "@tention/report-schema";
import { buildReportChecklist, type ChecklistItem } from "../report-checklist/checklist.js";

/** Capture Klaviyo Home evidence first (Executive Summary, Top 5 Flows), then reuse that toolbar-authorized tab for Business Review. */
const runnerSectionOrder = [
  "executive_summary", "previous_period_overview", "top_flows", "top_campaigns", "month_comparison",
  "campaign_performance", "campaign_metrics", "flow_performance", "flow_metrics", "deliverability",
  "email_subscriber_growth",
] as const;


export interface ReportRunnerState {
  required: ChecklistItem[];
  completed: number;
  next: ChecklistItem | null;
  isComplete: boolean;
}

/** The runner deliberately considers only required, screenshot-backed sections. */
export function getReportRunnerState(report: ReportDraft): ReportRunnerState {
  const required = buildReportChecklist(report)
    .filter(({ requirement, screenshotType }) => requirement === "required" && screenshotType !== null)
    .sort((left, right) => runnerIndex(left.section) - runnerIndex(right.section));
  const completed = required.filter(({ state }) => state === "approved").length;
  return {
    required,
    completed,
    next: required.find(({ state }) => state !== "approved") ?? null,
    isComplete: completed === required.length,
  };
}

/** Fresh automatic runs intentionally recapture every supported automatic slot,
 * independently of approval state and of unrelated required manual targets. */
export function getAutomaticCapturePlan(report: ReportDraft): ChecklistItem[] {
  // The same per-report contract the API's automatic-run routes accept (no separate extension list to drift).
  const supported = automaticRunSectionsFor(report);
  return buildReportChecklist(report)
    .filter(({ screenshotType }) => screenshotType !== null && supported.includes(screenshotType))
    .sort((left, right) => runnerIndex(left.section) - runnerIndex(right.section));
}

/** A resume captures only the automatic sections that are missing or stale; saved sections are kept (never recaptured). */
export function getAutomaticResumeQueue(report: ReportDraft): ChecklistItem[] {
  return getAutomaticCapturePlan(report).filter(({ state }) => state === "missing" || state === "stale");
}

function runnerIndex(section: ChecklistItem["section"]): number {
  const index = runnerSectionOrder.indexOf(section as typeof runnerSectionOrder[number]);
  return index === -1 ? runnerSectionOrder.length + 1 : index;
}
