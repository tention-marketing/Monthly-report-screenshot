import type { ReportDraft, ScreenshotRecord, ScreenshotType, WeeklySummaryResult } from "@tention/report-schema";
import { formatWeeklyRange, isAcceptedCapture, WEEKLY_CAPTURE_TYPES, WEEKLY_TEMPLATE_VERSION, weeklySummary } from "@tention/report-schema";
import type { ScreenshotStorage } from "../../storage/screenshot-storage.js";

/**
 * Weekly-v2 report content: everything the weekly template shows, composed from the report's own validated evidence
 * and its stored weekly content. Built once, then rendered by the weekly section registry into the PDF and the Google
 * Doc, so both always show the same values. Nothing here is derived from screenshot pixels.
 */
export interface WeeklyEvidenceImage {
  screenshotType: ScreenshotType; screenshotId: string; sha256: string; width: number; height: number; imageDataUrl: string;
  /** The exact dates this evidence shows (the current week, or the previous week for the previous overview). */
  periodStart: string; periodEnd: string; periodLabel: string;
}
export interface WeeklyReportContent {
  templateVersion: typeof WEEKLY_TEMPLATE_VERSION;
  brandName: string;
  /** "Weekly Performance Report, December 1–7, 2026" */
  title: string;
  periodLabel: string; previousPeriodLabel: string;
  /** Verified summary values, or why they are not verified (preview shows "Not verified"; generation is blocked). */
  summary: WeeklySummaryResult;
  overview: { previous: WeeklyEvidenceImage; current: WeeklyEvidenceImage };
  topCampaigns: WeeklyEvidenceImage;
  topFlows: WeeklyEvidenceImage;
  /** The account manager's optional Next week's Plan; null renders a clean empty area. */
  nextWeekPlan: string | null;
}

export class WeeklyEvidenceMissingError extends Error {
  constructor(public readonly screenshotType: ScreenshotType) { super(`Required weekly ${screenshotType} screenshot asset is unavailable.`); this.name = "WeeklyEvidenceMissingError"; }
}

/** Composes a weekly-v2 report. Every required capture must be accepted, period-confirmed and match its stored bytes. */
export async function buildWeeklyReportContent(report: ReportDraft, storage: ScreenshotStorage): Promise<WeeklyReportContent> {
  const periodLabel = formatWeeklyRange(report.period.startDate, report.period.endDate);
  const previousPeriodLabel = formatWeeklyRange(report.period.previousStartDate, report.period.previousEndDate);
  const images = new Map<ScreenshotType, WeeklyEvidenceImage>();
  for (const type of WEEKLY_CAPTURE_TYPES) {
    const shot = report.screenshots.find((candidate) => candidate.type === type);
    if (!shot || !isRenderable(shot)) throw new WeeklyEvidenceMissingError(type);
    const asset = await storage.get(shot.storageKey);
    if (!asset || asset.sha256 !== shot.sha256 || asset.byteSize !== shot.byteSize) throw new WeeklyEvidenceMissingError(type);
    const previous = type === "previous_period_overview";
    images.set(type, {
      screenshotType: type, screenshotId: shot.id, sha256: shot.sha256, width: shot.width, height: shot.height,
      imageDataUrl: `data:image/png;base64,${asset.bytes.toString("base64")}`,
      periodStart: previous ? report.period.previousStartDate : report.period.startDate,
      periodEnd: previous ? report.period.previousEndDate : report.period.endDate,
      periodLabel: previous ? previousPeriodLabel : periodLabel,
    });
  }
  return {
    templateVersion: WEEKLY_TEMPLATE_VERSION, brandName: report.client.name,
    title: `Weekly Performance Report, ${periodLabel}`, periodLabel, previousPeriodLabel,
    summary: weeklySummary(report),
    overview: { previous: images.get("previous_period_overview")!, current: images.get("overview")! },
    topCampaigns: images.get("top_campaigns")!, topFlows: images.get("top_flows")!,
    nextWeekPlan: report.weeklyContent?.nextWeekPlan ?? null,
  };
}

/**
 * The weekly-v2 source fingerprint: every input that changes the rendered weekly report (template, identity, period,
 * each capture's exact bytes, the verified summary values and the plan). A generated artifact is current only while
 * its fingerprint matches.
 */
export function weeklyFingerprintInput(report: ReportDraft, content: WeeklyReportContent): unknown {
  const summary = content.summary.ok
    ? { currency: content.summary.summary.currency, values: [content.summary.summary.totalRevenue.amount, content.summary.summary.totalAttributedRevenue.amount, content.summary.summary.emailAttributedRevenue.amount, content.summary.summary.campaignRevenuePercentage.value, content.summary.summary.flowRevenuePercentage.value] }
    : { issues: content.summary.issues.map(({ code, metric }) => [code, metric]) };
  const captures = [content.overview.current, content.overview.previous, content.topCampaigns, content.topFlows].map(({ screenshotType, screenshotId, sha256, width, height }) => ({ screenshotType, screenshotId, sha256, width, height }));
  return { reportType: "weekly", templateVersion: content.templateVersion, reportId: report.id, client: { id: report.client.id, name: report.client.name }, period: report.period, captures, summary, nextWeekPlan: content.nextWeekPlan };
}

function isRenderable(screenshot: ScreenshotRecord): screenshot is ScreenshotRecord & { storageKey: string; sha256: string; byteSize: number } {
  return isAcceptedCapture(screenshot) && screenshot.periodConfirmed && screenshot.mimeType === "image/png" && Boolean(screenshot.storageKey && screenshot.sha256 && screenshot.byteSize);
}
