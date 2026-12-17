import { createHash } from "node:crypto";
import type { ReportDraft, ReportSectionKey, ScreenshotRecord } from "@tention/report-schema";
import { COVER_METRICS, formatWeeklyPeriodLabel, isAcceptedCapture, LEGACY_WEEKLY_TEMPLATE_VERSION, reportCaptureSpecByScreenshotType, reportCover, screenshotSectionMapping } from "@tention/report-schema";
import type { ScreenshotStorage } from "../../storage/screenshot-storage.js";

/**
 * Retired weekly-v1 format: historical lookup only. Weekly reports generated before weekly-v2 keep their stored PDF as
 * their record. That artifact is found by the source fingerprint it was stored under, so this module reproduces the
 * weekly-v1 fingerprint exactly (pinned by weekly-legacy-v1.test.ts and checked against a real stored artifact). There
 * is no weekly-v1 renderer any more: a weekly-v1 report is never re-rendered, only its stored PDF is served.
 */

/** The sections weekly-v1 rendered (its layout's screenshot slots), in layout order. */
const WEEKLY_V1_SECTIONS: readonly ReportSectionKey[] = ["executive_summary", "top_campaigns", "top_flows", "month_comparison", "campaign_performance", "flow_performance", "campaign_metrics", "flow_metrics", "deliverability", "email_subscriber_growth"];

export class LegacyWeeklyEvidenceMissingError extends Error {
  constructor(public readonly section: ReportSectionKey) { super(`Required ${section} screenshot asset is unavailable.`); this.name = "LegacyWeeklyEvidenceMissingError"; }
}

export async function legacyWeeklyV1Fingerprint(report: ReportDraft, storage: ScreenshotStorage): Promise<string> {
  const weekLabel = formatWeeklyPeriodLabel(report.period.startDate, report.period.endDate);
  const included = new Map<ReportSectionKey, { key: ReportSectionKey; width: number; height: number; periodNote: string | null }>();
  for (const screenshot of report.screenshots) {
    const section = screenshotSectionMapping[screenshot.type];
    if (report.sections[section] === "disabled" || !isRenderable(screenshot) || !WEEKLY_V1_SECTIONS.includes(section)) continue;
    const asset = await storage.get(screenshot.storageKey);
    if (!asset || asset.sha256 !== screenshot.sha256 || asset.byteSize !== screenshot.byteSize) {
      if (report.sections[section] === "required") throw new LegacyWeeklyEvidenceMissingError(section);
      continue;
    }
    const growth = screenshot.type === "email_subscriber_growth" ? screenshot.sourceProof?.subscriberGrowth : undefined;
    const periodNote = reportCaptureSpecByScreenshotType[screenshot.type].datePolicy === "ROLLING_30_DAY"
      ? `Klaviyo rolling last-30-days view as of ${formatInstant(screenshot.capturedAt, report.client.timezone)}; not limited to ${weekLabel}.`
      : growth ? `${formatRange(report.period.startDate, report.period.endDate)} · Email subscribers ${formatCount(growth.emailSubscribers)} · New subscribers ${formatCount(growth.newSubscribers)} · Exclusions ${formatCount(growth.exclusions)}`
      : null;
    included.set(section, { key: section, width: screenshot.width, height: screenshot.height, periodNote });
  }
  const sections = [...included.values()].map((section) => {
    const screenshot = report.screenshots.find((value) => screenshotSectionMapping[value.type] === section.key)!;
    return { key: section.key, id: screenshot.id, sha256: screenshot.sha256, width: section.width, height: section.height, periodNote: section.periodNote };
  });
  const cover = reportCover(report);
  const coverFingerprint = cover.ok ? { currency: cover.cover.currency, values: COVER_METRICS.map(({ key }) => cover.cover.metrics[key].amount), screenshotId: cover.cover.screenshotId } : null;
  // Weekly-v1 never stored typed content: its normalized content was always empty.
  const content = { headlineMetrics: { totalRevenue: null, emailAttributedRevenue: null, campaignRevenue: null, flowRevenue: null }, analysisBlocks: [], nextMonthPlan: null };
  return createHash("sha256").update(JSON.stringify({ reportType: "weekly", reportId: report.id, client: { id: report.client.id, name: report.client.name }, period: report.period, sections, content, layoutVersion: LEGACY_WEEKLY_TEMPLATE_VERSION, coverRevision: 1, cover: coverFingerprint })).digest("hex");
}

function isRenderable(screenshot: ScreenshotRecord): screenshot is ScreenshotRecord & { storageKey: string; sha256: string; byteSize: number } { return isAcceptedCapture(screenshot) && screenshot.periodConfirmed && screenshot.mimeType === "image/png" && Boolean(screenshot.storageKey && screenshot.sha256 && screenshot.byteSize); }
function formatInstant(value: string, timeZone: string): string { return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone }).format(new Date(value)); }
function formatCount(value: number): string { return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value); }
function formatRange(start: string, end: string): string { const date = (value: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`)); return `${date(start)} - ${date(end)}`; }
