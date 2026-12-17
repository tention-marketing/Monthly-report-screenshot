import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { createReportDraft, createWeeklyReportDraft, setWeeklyNextWeekPlan, upsertScreenshotMetadata } from "@tention/report-domain";
import {
  createScreenshotSourceProof, formatWeeklyRange, screenshotSectionMapping, WEEKLY_CAPTURE_TYPES,
  type BusinessPerformanceEvidence, type ReportDraft, type ScreenshotType, type SectionConfiguration,
} from "@tention/report-schema";
import { InMemoryScreenshotStorage } from "../storage/screenshot-storage.js";
import { REFERENCE_PREVIOUS_WEEK_EVIDENCE, REFERENCE_WEEK_EVIDENCE, SUMMARY_EVIDENCE } from "../test-support/business-performance.js";
import { buildReportDocumentModel, pdfPageFor, renderReportHtml } from "./report-document.js";
import { renderReportGoogleDocHtml } from "./report-google-doc.js";
import { PlaywrightPdfRenderer } from "./pdf-renderer.js";
import { rasterizePdfForQa } from "./pdf-page-qa.js";

/**
 * Visual QA for the weekly-v2 template: the reference week (Dec 1–7, 2026), a cross-month week with a long plan and a
 * cross-year week, plus one monthly report on its unchanged A4 landscape path, rendered through the real Chromium PDF
 * renderer with screenshot sizes taken from real Klaviyo captures, then every page rasterized. Fixture images only.
 * Usage: tsx src/reports/weekly-pdf-smoke.ts [outputDirectory]
 */
const SIZE: Record<string, [number, number]> = {
  overview: [1403, 735], previous_period_overview: [1403, 735], top_campaigns: [1663, 673], top_flows: [1369, 632],
  month_comparison: [1400, 820], campaign_performance: [1200, 760], flow_performance: [1200, 760], deliverability: [1100, 900], campaign_metrics: [2400, 900], flow_metrics: [2400, 900],
};
const MONTHLY_TYPES = ["overview", "top_campaigns", "top_flows", "month_comparison", "campaign_performance", "flow_performance", "deliverability", "campaign_metrics", "flow_metrics"] as const satisfies readonly ScreenshotType[];

function fixturePng(type: string, label: string): Buffer {
  const [width, height] = SIZE[type]!;
  const canvas = createCanvas(width, height); const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff"; context.fillRect(0, 0, width, height);
  context.strokeStyle = "#d0d5dd"; context.lineWidth = 4; context.strokeRect(2, 2, width - 4, height - 4);
  context.fillStyle = "#172026"; context.font = "bold 44px sans-serif"; context.fillText(`${type} fixture`, 40, 80);
  context.font = "30px sans-serif"; context.fillStyle = "#475467"; context.fillText(label, 40, 130);
  for (let index = 0; index < 10; index += 1) {
    const barHeight = (index % 5 + 2) * ((height - 260) / 8);
    context.fillStyle = index % 2 ? "#cfe3d8" : "#5b8def";
    context.fillRect(40 + index * ((width - 80) / 10), height - 50 - barHeight, (width - 80) / 10 - 14, barHeight);
  }
  return canvas.toBuffer("image/png");
}

async function captured(report: ReportDraft, storage: InMemoryScreenshotStorage, types: readonly ScreenshotType[], evidence: { current: BusinessPerformanceEvidence; previous: BusinessPerformanceEvidence }, now: Date): Promise<ReportDraft> {
  for (const type of types) {
    const id = crypto.randomUUID(); const key = `reports/${report.id}/${type}/${id}.png`;
    const previous = type === "previous_period_overview";
    const label = previous ? formatWeeklyRange(report.period.previousStartDate, report.period.previousEndDate) : formatWeeklyRange(report.period.startDate, report.period.endDate);
    const asset = await storage.put(key, fixturePng(type, label));
    const [width, height] = SIZE[type]!;
    const proof = createScreenshotSourceProof(type, report.period, undefined,
      type === "top_campaigns" ? { accountIdentity: "Fixture", clientTimezone: report.client.timezone, visibleMetricLabel: "Placed Order", rankingMethod: "complete-result-set", eligibleRowCount: 1, includedRowCount: 1, rows: [{ name: "Campaign", type: "Email", status: "Sent", sendDate: report.period.startDate, openRate: "10%", clickRate: "1%", placedOrderValue: 1 }] } : null,
      null, type === "overview" ? evidence.current : previous ? evidence.previous : null);
    const sourceUrl = type === "top_campaigns" ? "https://www.klaviyo.com/omnicampaigns" : type === "deliverability" ? "https://www.klaviyo.com/analytics/deliverability/email/score" : "https://www.klaviyo.com/dashboard";
    report = upsertScreenshotMetadata(report, { id, clientId: report.client.id, reportMonth: report.reportMonth, ...(report.reportType === "weekly" ? { reportPeriod: { startDate: report.period.startDate, endDate: report.period.endDate } } : {}), type, capturedAt: now.toISOString(), sourceUrl, width, height, approved: true, approvedAt: now.toISOString(), periodConfirmed: true, storageKey: key, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256, sourceProof: proof }, type, { now });
  }
  if (report.validation.errors.length) throw new Error(`fixture invalid: ${JSON.stringify(report.validation.errors)}`);
  return report;
}

const shownRange = (start: string, end: string) => { const show = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }); return `${show(start)} - ${show(end)}`; };
const LONG_PLAN = "Launch the holiday gift guide campaign to engaged subscribers on Tuesday, then resend to non-openers on Thursday with a new subject line.\n\nA/B test the welcome flow's first email (discount vs. free shipping) and review results next Monday.\n\nRefresh the browse abandonment flow creative with winter collection imagery; keep timing unchanged.";

const output = process.argv[2] ?? await mkdtemp(join(tmpdir(), "tention-weekly-pdf-"));
const renderer = new PlaywrightPdfRenderer();
const reference = { id: "steven-dann-fixture", name: "Steven Dann", timezone: "America/Toronto", currency: "USD" };
try {
  const results: Record<string, unknown> = {};
  const weeks = [
    { kind: "weekly-reference", start: "2026-12-01", now: new Date("2026-12-09T15:00:00Z"), plan: null },
    { kind: "weekly-cross-month-plan", start: "2026-11-30", now: new Date("2026-12-08T15:00:00Z"), plan: LONG_PLAN },
    { kind: "weekly-cross-year", start: "2026-12-28", now: new Date("2027-01-05T15:00:00Z"), plan: "Plan the January clearance send." },
  ] as const;
  for (const week of weeks) {
    const storage = new InMemoryScreenshotStorage();
    let report = createWeeklyReportDraft({ client: reference, periodStart: week.start }, { now: week.now });
    report = await captured(report, storage, WEEKLY_CAPTURE_TYPES, {
      current: { ...REFERENCE_WEEK_EVIDENCE, visiblePeriodText: shownRange(report.period.startDate, report.period.endDate) },
      previous: { ...REFERENCE_PREVIOUS_WEEK_EVIDENCE, visiblePeriodText: shownRange(report.period.previousStartDate, report.period.previousEndDate) },
    }, week.now);
    if (week.plan) report = setWeeklyNextWeekPlan(report, week.plan, { now: week.now });
    const model = await buildReportDocumentModel(report, storage, week.now);
    const html = renderReportHtml(model);
    const pdfPath = join(output, `${week.kind}.pdf`);
    await writeFile(pdfPath, await renderer.render(html, pdfPageFor(model)));
    await writeFile(join(output, `${week.kind}.html`), html); await writeFile(join(output, `${week.kind}-google-doc.html`), renderReportGoogleDocHtml(model));
    const qa = await rasterizePdfForQa(pdfPath, join(output, `${week.kind}-pages`));
    const summary = model.weekly?.summary;
    results[week.kind] = { pdfPath, templateVersion: model.templateVersion, title: model.weekly?.title, summary: summary?.ok ? { brand: summary.summary.brandName, totalRevenue: summary.summary.totalRevenue.formatted, totalAttributed: summary.summary.totalAttributedRevenue.formatted, email: summary.summary.emailAttributedRevenue.formatted, campaigns: summary.summary.campaignRevenuePercentage.formatted, flows: summary.summary.flowRevenuePercentage.formatted } : summary?.issues, physicalPageCount: qa.pageCount, pageSizePx: qa.pages.map(({ width, height }) => `${width}x${height}`), blankPages: qa.blankPages, pageImages: qa.pages.map(({ file }) => file) };
  }
  // Monthly, on its unchanged A4 landscape path, for comparison.
  const storage = new InMemoryScreenshotStorage(); const now = new Date("2026-12-14T15:00:00Z");
  const sections: SectionConfiguration = Object.fromEntries(MONTHLY_TYPES.map((type) => [screenshotSectionMapping[type], "required" as const]));
  const monthly = await captured(createReportDraft({ client: { ...reference, id: "monthly-fixture", name: "Fixture Client" }, reportMonth: { year: 2026, month: 11 }, sections }, { now }), storage, MONTHLY_TYPES, { current: { ...SUMMARY_EVIDENCE, visiblePeriodText: "Nov 1, 2026 - Nov 30, 2026" }, previous: SUMMARY_EVIDENCE }, now);
  const model = await buildReportDocumentModel(monthly, storage, now);
  const pdfPath = join(output, "monthly.pdf");
  await writeFile(pdfPath, await renderer.render(renderReportHtml(model), pdfPageFor(model)));
  const qa = await rasterizePdfForQa(pdfPath, join(output, "monthly-pages"));
  results.monthly = { pdfPath, templateVersion: model.templateVersion, pageOptions: pdfPageFor(model) ?? "default (A4 landscape)", physicalPageCount: qa.pageCount, expectedPageCount: model.pages.length + 1, pageSizePx: qa.pages[0] ? `${qa.pages[0].width}x${qa.pages[0].height}` : null, blankPages: qa.blankPages, contactSheet: qa.contactSheet };
  console.log(JSON.stringify(results, null, 2));
} finally { await renderer.close(); }
