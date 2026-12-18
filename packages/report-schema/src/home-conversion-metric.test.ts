import { describe, expect, it } from "vitest";
import {
  captureMatchesReport, createScreenshotSourceProof, homeCaptureMetricIssue, homeCaptureMetricIssues, isHomeCaptureType, matchesReportCaptureSpec,
  reportConversionMetricLabel, reportCover, weeklySummary, type BusinessPerformanceEvidence, type ReportDraft, type ScreenshotType,
} from "./index.js";

/**
 * Every Klaviyo Home value (Business performance summary for Executive Summary / weekly Current + Previous Week, and Top
 * Flows) follows Home's page-level Conversion metric. Live, Adept Engraving (Client Setup: Placed Order): the weekly
 * overviews passed under Checkout Success. One report holds Home captures from exactly one metric: its own.
 */
const weekly = { startDate: "2026-12-11", endDate: "2026-12-17", previousStartDate: "2026-12-04", previousEndDate: "2026-12-10" };
const client = { id: "adept", name: "Adept Engraving LLC", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "Xiv7fE" } };
const proofUnder = (type: ScreenshotType, metric: string | null, evidence: BusinessPerformanceEvidence | null = null, period = weekly) => {
  const proof = createScreenshotSourceProof(type, period, undefined, null, null, evidence);
  return metric ? { ...proof, conversionMetric: { label: metric } } : proof;
};
const shot = (type: ScreenshotType, metric: string | null, evidence: BusinessPerformanceEvidence | null = null) => ({ type, sourceProof: proofUnder(type, metric, evidence) });

describe("one conversion metric per report across every Klaviyo Home capture", () => {
  it("Home captures are exactly the Klaviyo Home source family: Executive Summary / Overviews and Top Flows", () => {
    expect(isHomeCaptureType("overview")).toBe(true);
    expect(isHomeCaptureType("previous_period_overview")).toBe(true);
    expect(isHomeCaptureType("top_flows")).toBe(true);
    expect(isHomeCaptureType("top_campaigns")).toBe(false);
    expect(isHomeCaptureType("email_subscriber_growth")).toBe(false);
  });

  it("the report's metric is its frozen snapshot; Client Setup only for reports created before snapshots; never a default", () => {
    expect(reportConversionMetricLabel({ client }, "Checkout Success")).toBe("Placed Order");
    expect(reportConversionMetricLabel({ client: { conversionMetric: null } }, "Placed Order")).toBe("Placed Order");
    expect(reportConversionMetricLabel({ client: { conversionMetric: null } })).toBeNull();
  });

  it.each(["overview", "previous_period_overview", "top_flows"] as const)("%s under Checkout Success does not belong to a Placed Order report", (type) => {
    expect(homeCaptureMetricIssue({ client }, type, proofUnder(type, "Checkout Success"))).toMatch(/Checkout Success.*Placed Order/);
    expect(captureMatchesReport({ client }, type, proofUnder(type, "Checkout Success"))).toBe(false);
    expect(captureMatchesReport({ client }, type, proofUnder(type, "Placed Order"))).toBe(true);
  });

  it.each(["overview", "previous_period_overview", "top_flows"] as const)("%s with no recorded metric (captured before verification) is not trusted", (type) => {
    expect(matchesReportCaptureSpec(type, proofUnder(type, null))).toBe(true);
    expect(captureMatchesReport({ client }, type, proofUnder(type, null))).toBe(false);
  });

  it("near-miss metrics never match; case and spacing never matter", () => {
    expect(captureMatchesReport({ client }, "overview", proofUnder("overview", "Placed Order Value"))).toBe(false);
    expect(captureMatchesReport({ client }, "overview", proofUnder("overview", "placed  ORDER"))).toBe(true);
  });

  it("a non-Home capture never carries a Home metric and is unaffected by it", () => {
    expect(captureMatchesReport({ client }, "top_campaigns", createScreenshotSourceProof("top_campaigns", weekly))).toBe(true);
    expect(matchesReportCaptureSpec("top_campaigns", { ...createScreenshotSourceProof("top_campaigns", weekly), conversionMetric: { label: "Placed Order" } })).toBe(false);
  });

  it("MIXED: Current Week under Placed Order + Previous Week under Checkout Success is reported, naming both metrics", () => {
    const result = homeCaptureMetricIssues({ client, screenshots: [shot("overview", "Placed Order"), shot("previous_period_overview", "Checkout Success"), shot("top_flows", "Placed Order")] });
    expect(result.metrics).toEqual(["Placed Order", "Checkout Success"]);
    expect(result.issues).toEqual([{ type: "previous_period_overview", message: expect.stringContaining("Checkout Success") }]);
  });

  it("a report whose Home captures all use its own metric has no issue", () => {
    expect(homeCaptureMetricIssues({ client, screenshots: [shot("overview", "Placed Order"), shot("previous_period_overview", "Placed Order"), shot("top_flows", "Placed Order")] })).toEqual({ issues: [], metrics: ["Placed Order"] });
  });
});

describe("cover and weekly summary never use Home values from another metric", () => {
  // The verified weekly reference values (weekly-v2.test.ts), Business performance summary as Home rendered it.
  const REFERENCE: BusinessPerformanceEvidence = { totalRevenue: "$285,275.76", totalAttributedRevenue: "$58,865.92", emailAttributedRevenue: "$53,574.70", smsAttributedRevenue: "$5,291.22", campaignRevenue: "$25,771.47", flowRevenue: "$33,094.45", visiblePeriodText: "Dec 1, 2026 - Dec 7, 2026", campaignRevenueShare: "43.78%", flowRevenueShare: "56.22%" };
  const period = { startDate: "2026-12-01", endDate: "2026-12-07", previousStartDate: "2026-11-24", previousEndDate: "2026-11-30" };
  const weeklyReport = (metric: string | null) => ({
    reportType: "weekly", client, reportMonth: { year: 2026, month: 12 }, period,
    screenshots: [{ id: "s1", clientId: "adept", reportMonth: { year: 2026, month: 12 }, reportPeriod: { startDate: period.startDate, endDate: period.endDate }, type: "overview", capturedAt: "2026-12-08T12:00:00Z",
      sourceUrl: "https://www.klaviyo.com/dashboard", width: 1400, height: 735, approved: true, approvedAt: "2026-12-08T12:00:00Z", periodConfirmed: true, storageKey: "k", mimeType: "image/png", byteSize: 1, sha256: "a".repeat(64),
      sourceProof: proofUnder("overview", metric, REFERENCE, period) }],
  }) as unknown as ReportDraft;

  it("control: the same values under Placed Order build the cover and the weekly summary", () => {
    expect(reportCover(weeklyReport("Placed Order")).ok).toBe(true);
    expect(weeklySummary(weeklyReport("Placed Order")).ok).toBe(true);
  });

  it("the cover refuses Checkout Success overview values on a Placed Order report, naming both metrics", () => {
    const cover = reportCover(weeklyReport("Checkout Success"));
    expect(cover).toMatchObject({ ok: false, issues: [{ code: "COVER_SOURCE_NOT_VERIFIED", message: expect.stringMatching(/Checkout Success.*Placed Order/) }] });
  });

  it("the cover refuses overview values whose metric was never verified", () => {
    expect(reportCover(weeklyReport(null))).toMatchObject({ ok: false, issues: [{ code: "COVER_SOURCE_NOT_VERIFIED" }] });
  });

  it("the weekly summary refuses Checkout Success overview values", () => {
    expect(weeklySummary(weeklyReport("Checkout Success")).ok).toBe(false);
  });
});
