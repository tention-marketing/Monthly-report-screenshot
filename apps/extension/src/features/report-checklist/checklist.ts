import {
  captureMatchesReport, isLegacyWeeklyReport, REPORT_CAPTURE_SPEC_V1, reportCaptureTypes, reportSectionKeySchema, screenshotSectionMapping,
  type ReportDraft, type ReportSectionKey, type ScreenshotType, type SectionRequirement,
} from "@tention/report-schema";

export interface ChecklistItem {
  section: ReportSectionKey;
  label: string;
  requirement: SectionRequirement;
  screenshotType: ScreenshotType | null;
  state: "missing" | "unapproved" | "approved" | "stale" | "not_required" | "disabled";
}

const baseLabels: Record<ReportSectionKey, string> = {
  executive_summary: "Executive Summary", top_campaigns: "Top 5 Campaigns", top_flows: "Top 5 Flows",
  month_comparison: "Month Comparison", campaign_performance: "Campaign Performance",
  flow_performance: "Flow Performance", signup_form: "Signup Form Performance", welcome_flow: "Welcome Flow Performance",
  customer_split: "Customer Split", deliverability: "Deliverability Score", campaign_metrics: "Campaign Metrics",
  flow_metrics: "Flow Metrics", list_growth: "Historical List Growth", analysis: "Analysis", next_month_plan: "Next Month Plan",
  email_subscriber_growth: "Subscriber Growth", previous_period_overview: "Overview - Previous Week", next_week_plan: "Next week's Plan",
};
/** Weekly wording for the same sections: the comparison is with the previous seven days, not the previous month. */
const weeklyLabels: Partial<Record<ReportSectionKey, string>> = { executive_summary: "Overview - Current Week", month_comparison: "Previous Week Comparison", top_campaigns: "Top Campaigns", top_flows: "Top Flows" };
const screenshotBySection = Object.fromEntries(
  Object.entries(screenshotSectionMapping).map(([type, section]) => [section, type]),
) as Partial<Record<ReportSectionKey, ScreenshotType>>;

/**
 * `clientSetupLabel`: the client's Client Setup conversion metric, used only for reports created before the metric was
 * snapshotted. A Klaviyo Home capture taken under another (or an unverified) metric is "stale" and is recaptured.
 */
export function buildReportChecklist(report: ReportDraft, clientSetupLabel?: string | null): ChecklistItem[] {
  // Weekly-v2: exactly the weekly capture contract, in capture order (the plan is edited separately, never a capture).
  if (report.reportType === "weekly" && !isLegacyWeeklyReport(report)) {
    const labels = { ...baseLabels, ...weeklyLabels };
    return reportCaptureTypes(report).map((screenshotType) => {
      const section = screenshotSectionMapping[screenshotType];
      const screenshot = report.screenshots.find(({ type }) => type === screenshotType);
      const state = !screenshot ? "missing" : !captureMatchesReport(report, screenshotType, screenshot.sourceProof, clientSetupLabel) ? "stale" : screenshot.approved ? "approved" : "unapproved";
      return { section, label: labels[section], requirement: "required", screenshotType, state };
    });
  }
  return reportSectionKeySchema.options
    .filter((section) => section !== "list_growth" && report.sections[section] !== undefined)
    .map((section) => {
      const labels = report.reportType === "weekly" ? { ...baseLabels, ...weeklyLabels } : baseLabels;
      const captureSpec = REPORT_CAPTURE_SPEC_V1.find((spec) => spec.key === section);
      const requirement = captureSpec?.automationStatus === "auto" ? "required" : report.sections[section]!;
      const screenshotType = screenshotBySection[section] ?? null;
      if (requirement === "disabled") return { section, label: labels[section], requirement, screenshotType, state: "disabled" };
      if (!screenshotType) return { section, label: labels[section], requirement, screenshotType, state: "not_required" };
      const screenshot = report.screenshots.find(({ type }) => type === screenshotType);
      const state = !screenshot ? "missing" : !captureMatchesReport(report, screenshotType, screenshot.sourceProof, clientSetupLabel) ? "stale" : screenshot.approved ? "approved" : "unapproved";
      return { section, label: labels[section], requirement, screenshotType, state };
    });
}

export function summarizeChecklist(items: readonly ChecklistItem[]) {
  const required = items.filter(({ requirement, screenshotType }) => requirement === "required" && screenshotType !== null);
  return { requiredTotal: required.length, requiredComplete: required.filter(({ state }) => state === "approved").length };
}
