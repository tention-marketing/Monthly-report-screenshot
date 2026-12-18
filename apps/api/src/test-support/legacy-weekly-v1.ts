import { createWeeklyReportDraft, upsertScreenshotMetadata, validateReportDraft } from "@tention/report-domain";
import { createScreenshotSourceProof as baseProof, isHomeCaptureType, type ReportDraft, type ScreenshotType, type SectionConfiguration } from "@tention/report-schema";
import { InMemoryScreenshotStorage } from "../storage/screenshot-storage.js";
import { SUMMARY_EVIDENCE } from "./business-performance.js";

// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' clients use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

/** A weekly report exactly as stored before weekly-v2 (weekly-v1 sections, ten captures, no weekly content). */
export const NOW = new Date("2026-12-16T15:00:00Z");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9J5c0AAAAASUVORK5CYII=", "base64");
/** The ten captures every weekly-v1 report made, in the order the automatic run saved them. */
const V1_TYPES = ["overview", "top_flows", "top_campaigns", "month_comparison", "campaign_performance", "campaign_metrics", "flow_performance", "flow_metrics", "deliverability", "email_subscriber_growth"] as const satisfies readonly ScreenshotType[];
/** The weekly-v1 section configuration (as stored on every weekly report created before weekly-v2). */
const V1_SECTIONS: SectionConfiguration = { executive_summary: "required", top_campaigns: "required", top_flows: "required", month_comparison: "required", campaign_performance: "required", flow_performance: "required", deliverability: "required", campaign_metrics: "required", flow_metrics: "required", analysis: "optional", email_subscriber_growth: "required" };

export async function legacyWeeklyV1Fixture(status: ReportDraft["status"] = "generated") {
  const storage = new InMemoryScreenshotStorage();
  // A weekly report as stored before weekly-v2: the weekly-v1 sections and no weekly content.
  const { weeklyContent: _none, ...created } = createWeeklyReportDraft({ client: { id: "fixture-client", name: "Fixture Client", timezone: "America/New_York", currency: "USD" }, periodEnd: "2026-12-15" }, { now: NOW, id: "3d0c6a52-6a51-4d6b-9e44-0d8d0b8d1a11" });
  let report: ReportDraft = { ...created, sections: V1_SECTIONS };
  for (const [index, type] of V1_TYPES.entries()) {
    const id = `0000000${index}-2222-4222-8222-222222222222`;
    const key = `reports/${report.id}/${type}/${id}.png`;
    const asset = await storage.put(key, Buffer.concat([PNG, Buffer.from(type)]));
    const proof = createScreenshotSourceProof(type, report.period, undefined,
      type === "top_campaigns" ? { accountIdentity: "Fixture Client", clientTimezone: "America/New_York", visibleMetricLabel: "Placed Order", rankingMethod: "complete-result-set", eligibleRowCount: 1, includedRowCount: 1, rows: [{ name: "Campaign", type: "Email", status: "Sent", sendDate: "2026-12-10", openRate: "10%", clickRate: "1%", placedOrderValue: 1 }] } : null,
      type === "email_subscriber_growth" ? { channel: "email", view: "growth", emailSubscribers: 17_698, newSubscribers: 243, exclusions: 99, changes: { emailSubscribers: null, newSubscribers: null, exclusions: null }, charts: { subscriberGrowthLine: true, newSubscribersExclusionsBar: true }, visiblePeriodText: "Dec 9 – Dec 15, 2026" } : null,
      type === "overview" ? { ...SUMMARY_EVIDENCE, visiblePeriodText: "Dec 9, 2026 - Dec 15, 2026" } : null);
    const sourceUrl = type === "top_campaigns" ? "https://www.klaviyo.com/omnicampaigns" : type === "deliverability" ? "https://www.klaviyo.com/analytics/deliverability/email/score" : type === "overview" || type === "top_flows" ? "https://www.klaviyo.com/dashboard" : "https://www.klaviyo.com/people/subscribers";
    report = upsertScreenshotMetadata(report, { id, clientId: report.client.id, reportMonth: report.reportMonth, reportPeriod: { startDate: report.period.startDate, endDate: report.period.endDate }, type, capturedAt: NOW.toISOString(), sourceUrl, width: 1400, height: 735, approved: false, approvedAt: null, captureOrigin: "live_acceptance_import", automatedValidatedAt: NOW.toISOString(), periodConfirmed: true, storageKey: key, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256, sourceProof: proof }, type, { now: NOW });
  }
  const stored = { ...report, status } as ReportDraft;
  return { report: { ...stored, validation: validateReportDraft(stored, { now: NOW }) }, storage };
}

