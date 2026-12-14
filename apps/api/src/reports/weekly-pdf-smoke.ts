import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { createWeeklyReportDraft, createReportDraft, upsertScreenshotMetadata } from "@tention/report-domain";
import { createScreenshotSourceProof, screenshotSectionMapping, type ReportDraft, type ScreenshotType, type SectionConfiguration } from "@tention/report-schema";
import { InMemoryScreenshotStorage } from "../storage/screenshot-storage.js";
import { SUMMARY_EVIDENCE } from "../test-support/business-performance.js";
import { buildReportDocumentModel, renderReportHtml } from "./report-document.js";
import { renderReportGoogleDocHtml } from "./report-google-doc.js";
import { PlaywrightPdfRenderer } from "./pdf-renderer.js";
import { rasterizePdfForQa } from "./pdf-page-qa.js";

/**
 * Renders a weekly report (and a monthly report, for comparison) through the real Chromium PDF renderer with realistic
 * screenshot sizes, then rasterizes every page for blank-page QA. Fixture screenshots only: never client data.
 * Usage: tsx src/reports/weekly-pdf-smoke.ts [outputDirectory]
 */
const NOW = new Date("2026-12-14T15:00:00Z");
const TYPES = ["overview", "top_campaigns", "top_flows", "month_comparison", "campaign_performance", "flow_performance", "deliverability", "campaign_metrics", "flow_metrics", "email_subscriber_growth"] as const satisfies readonly ScreenshotType[];
const SIZE: Record<string, [number, number]> = { overview: [1180, 760], top_campaigns: [1400, 620], top_flows: [1180, 700], month_comparison: [1400, 820], campaign_performance: [1200, 760], flow_performance: [1200, 760], deliverability: [1100, 900], campaign_metrics: [2400, 900], flow_metrics: [2400, 900], email_subscriber_growth: [2200, 1000] };
function fixturePng(type: string, label: string): Buffer {
  const [width, height] = SIZE[type]!;
  const canvas = createCanvas(width, height); const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff"; context.fillRect(0, 0, width, height);
  context.strokeStyle = "#1e6148"; context.lineWidth = 6; context.strokeRect(3, 3, width - 6, height - 6);
  context.fillStyle = "#172026"; context.font = "bold 48px sans-serif"; context.fillText(`${type} fixture`, 40, 90);
  context.font = "32px sans-serif"; context.fillText(label, 40, 150);
  for (let index = 0; index < 8; index += 1) { context.fillStyle = index % 2 ? "#cfe3d8" : "#9fc7b3"; context.fillRect(40 + index * ((width - 80) / 8), height - 60 - (index + 2) * ((height - 260) / 10), (width - 80) / 8 - 12, (index + 2) * ((height - 260) / 10)); }
  return canvas.toBuffer("image/png");
}
async function captured(report: ReportDraft, storage: InMemoryScreenshotStorage, label: string, now: Date): Promise<ReportDraft> {
  for (const type of TYPES) {
    const id = crypto.randomUUID(); const key = `reports/${report.id}/${type}/${id}.png`;
    const asset = await storage.put(key, fixturePng(type, label));
    const [width, height] = SIZE[type]!;
    const proof = createScreenshotSourceProof(type, report.period, undefined,
      type === "top_campaigns" ? { accountIdentity: "Fixture Client", clientTimezone: "America/New_York", visibleMetricLabel: "Placed Order", rankingMethod: "complete-result-set", eligibleRowCount: 1, includedRowCount: 1, rows: [{ name: "Campaign", type: "Email", status: "Sent", sendDate: report.period.startDate, openRate: "10%", clickRate: "1%", placedOrderValue: 1 }] } : null,
      type === "email_subscriber_growth" ? { channel: "email", view: "growth", emailSubscribers: 17_698, newSubscribers: 243, exclusions: 99, changes: { emailSubscribers: null, newSubscribers: null, exclusions: null }, charts: { subscriberGrowthLine: true, newSubscribersExclusionsBar: true }, visiblePeriodText: label } : null,
      type === "overview" ? { ...SUMMARY_EVIDENCE, visiblePeriodText: label } : null);
    const sourceUrl = type === "top_campaigns" ? "https://www.klaviyo.com/omnicampaigns" : type === "deliverability" ? "https://www.klaviyo.com/analytics/deliverability/email/score" : type === "overview" || type === "top_flows" ? "https://www.klaviyo.com/dashboard" : "https://www.klaviyo.com/people/subscribers";
    report = upsertScreenshotMetadata(report, { id, clientId: report.client.id, reportMonth: report.reportMonth, ...(report.reportType === "weekly" ? { reportPeriod: { startDate: report.period.startDate, endDate: report.period.endDate } } : {}), type, capturedAt: NOW.toISOString(), sourceUrl, width, height, approved: true, approvedAt: NOW.toISOString(), periodConfirmed: true, storageKey: key, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256, sourceProof: proof }, type, { now });
  }
  if (report.validation.errors.length) throw new Error(`fixture invalid: ${JSON.stringify(report.validation.errors)}`);
  return report;
}

const output = process.argv[2] ?? await mkdtemp(join(tmpdir(), "tention-weekly-pdf-"));
const renderer = new PlaywrightPdfRenderer();
const client = { id: "fixture-client", name: "Fixture Client", timezone: "America/New_York", currency: "USD" };
const sections: SectionConfiguration = Object.fromEntries(TYPES.map((type) => [screenshotSectionMapping[type], "required" as const]));
try {
  const results: Record<string, unknown> = {};
  for (const [kind, draft, label] of [
    ["weekly", createWeeklyReportDraft({ client, periodStart: "2026-12-07", sections }, { now: NOW }), "Dec 7 – Dec 13, 2026"],
    ["weekly-cross-year", createWeeklyReportDraft({ client, periodStart: "2026-12-28", sections }, { now: new Date("2027-01-05T15:00:00Z") }), "Dec 28, 2026 – Jan 3, 2027"],
    ["monthly", createReportDraft({ client, reportMonth: { year: 2026, month: 11 }, sections }, { now: NOW }), "Nov 1 – Nov 30, 2026"],
  ] as const) {
    const storage = new InMemoryScreenshotStorage();
    const now = kind === "weekly-cross-year" ? new Date("2027-01-05T15:00:00Z") : NOW;
    const report = await captured(draft, storage, label, now);
    const model = await buildReportDocumentModel(report, storage, now);
    const html = renderReportHtml(model);
    const pdf = await renderer.render(html);
    const pdfPath = join(output, `${kind}.pdf`);
    await writeFile(pdfPath, pdf); await writeFile(join(output, `${kind}.html`), html); await writeFile(join(output, `${kind}-google-doc.html`), renderReportGoogleDocHtml(model));
    const qa = await rasterizePdfForQa(pdfPath, join(output, `${kind}-pages`));
    results[kind] = { pdfPath, templateVersion: model.templateVersion, renderedPages: model.pages.map(({ key, title }) => `${key}: ${title}`), physicalPageCount: qa.pageCount, expectedPageCount: model.pages.length + 1, blankPages: qa.blankPages, contactSheet: qa.contactSheet, cover: model.cover.ok ? "verified" : model.cover.issues };
  }
  console.log(JSON.stringify(results, null, 2));
} finally { await renderer.close(); }
