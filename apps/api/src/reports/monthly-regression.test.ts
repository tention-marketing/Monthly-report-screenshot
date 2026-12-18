import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createReportDraft, upsertScreenshotMetadata } from "@tention/report-domain";
import { createScreenshotSourceProof as baseProof, isHomeCaptureType, screenshotSectionMapping, type ReportDraft, type ScreenshotType, type SectionConfiguration } from "@tention/report-schema";
import { InMemoryScreenshotStorage } from "../storage/screenshot-storage.js";
import { SUMMARY_EVIDENCE } from "../test-support/business-performance.js";
import { buildReportDocumentModel, renderReportHtml } from "./report-document.js";
import { renderReportGoogleDocHtml } from "./report-google-doc.js";
import { driveFileName, googleDocName } from "../delivery/google-drive-delivery.js";
import { finalPdfFilename } from "./report-month-safety.js";

// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' clients use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

/**
 * Weekly reporting must never change a monthly report. These values were recorded from the monthly code before weekly
 * support existed: a changed monthly fingerprint would make every existing monthly PDF "stale" (it could no longer be
 * reopened or redownloaded), and changed HTML/Doc/Drive names would silently alter historical monthly output.
 */
const now = new Date("2026-10-09T12:00:00Z");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9J5c0AAAAASUVORK5CYII=", "base64");
const types = ["overview", "top_campaigns", "top_flows", "month_comparison", "campaign_performance", "flow_performance", "deliverability", "campaign_metrics", "flow_metrics", "email_subscriber_growth"] as const satisfies readonly ScreenshotType[];
const sections = Object.fromEntries(types.map((type) => [screenshotSectionMapping[type], "required"])) as SectionConfiguration;

async function monthlyFixture() {
  const storage = new InMemoryScreenshotStorage();
  let report: ReportDraft = createReportDraft({ client: { id: "club-furniture", name: "Club Furniture", timezone: "America/New_York", currency: "USD" }, reportMonth: { year: 2026, month: 9 }, sections }, { now, id: "8f0c3a52-6a51-4d6b-9e44-0d8d0b8d1a11" });
  for (const [index, type] of types.entries()) {
    const assetId = `0000000${index}-1111-4111-8111-111111111111`;
    const key = `reports/${report.id}/${type}/${assetId}.png`;
    const asset = await storage.put(key, Buffer.concat([png, Buffer.from(type)]));
    const proof = createScreenshotSourceProof(type, report.period, undefined,
      type === "top_campaigns" ? { accountIdentity: "Club Furniture", clientTimezone: "America/New_York", visibleMetricLabel: "Placed Order", rankingMethod: "complete-result-set", eligibleRowCount: 1, includedRowCount: 1, rows: [{ name: "Campaign", type: "Email", status: "Sent", sendDate: "2026-09-03", openRate: "10%", clickRate: "1%", placedOrderValue: 1 }] } : null,
      type === "email_subscriber_growth" ? { channel: "email", view: "growth", emailSubscribers: 17_698, newSubscribers: 943, exclusions: 499, changes: { emailSubscribers: null, newSubscribers: null, exclusions: null }, charts: { subscriberGrowthLine: true, newSubscribersExclusionsBar: true }, visiblePeriodText: "Sep 1 – Sep 30, 2026" } : null,
      type === "overview" ? SUMMARY_EVIDENCE : null);
    const sourceUrl = type === "top_campaigns" ? "https://www.klaviyo.com/omnicampaigns" : type === "deliverability" ? "https://www.klaviyo.com/analytics/deliverability/email/score" : type === "overview" || type === "top_flows" ? "https://www.klaviyo.com/dashboard" : "https://www.klaviyo.com/people/subscribers";
    report = upsertScreenshotMetadata(report, { id: assetId, clientId: report.client.id, reportMonth: report.reportMonth, type, capturedAt: now.toISOString(), sourceUrl, width: 1440, height: 720, approved: true, approvedAt: now.toISOString(), periodConfirmed: true, storageKey: key, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256, sourceProof: proof }, type, { now });
  }
  return { report, storage };
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

describe("monthly output is byte-identical to the pre-weekly baseline", () => {
  it("keeps the monthly fingerprint, template version, PDF HTML, Google Doc HTML and every file name", async () => {
    const { report, storage } = await monthlyFixture();
    expect(report.validation.errors).toEqual([]);
    const model = await buildReportDocumentModel(report, storage, now);
    expect(model.templateVersion).toBe("tention-monthly-v1");
    expect({
      fingerprint: model.sourceFingerprint,
      html: sha(renderReportHtml(model)),
      doc: sha(renderReportGoogleDocHtml(model)),
      pdf: finalPdfFilename(report), drive: driveFileName(report), docName: googleDocName(report),
    }).toEqual(BASELINE);
  });
});

const BASELINE = {
  fingerprint: "74da200b998951c4ca190f0d03628a5096f198409b2072c9aed9c18771df2a29",
  html: "f62f37348c31b0204c7a02b804e06d542d7be7cc7e14433d9c54325077787f33",
  doc: "6d49173fba1dc60e86b92c220fcb1a995a94d275ac877e0bd0247de9460f07ef",
  pdf: "Club-Furniture-September-2026-Monthly-Report.pdf",
  drive: "Club Furniture - September 2026.pdf",
  docName: "Club Furniture - September 2026",
};
