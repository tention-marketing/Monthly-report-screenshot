import { describe, expect, it } from "vitest";
import {
  automaticCaptureTypesForSections, createScreenshotSourceProof as baseProof, isHomeCaptureType, formatWeeklyRange, parseDisplayedPercent, REPORT_CAPTURE_SPEC_V1, reportCaptureTypes, shareHundredths,
  weeklySummary, type BusinessPerformanceEvidence, type ReportDraft,
} from "./index.js";
// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' reports use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

const REFERENCE: BusinessPerformanceEvidence = { totalRevenue: "$285,275.76", totalAttributedRevenue: "$58,865.92", emailAttributedRevenue: "$53,574.70", smsAttributedRevenue: "$5,291.22", campaignRevenue: "$25,771.47", flowRevenue: "$33,094.45", visiblePeriodText: "Dec 1, 2026 - Dec 7, 2026", campaignRevenueShare: "43.78%", flowRevenueShare: "56.22%" };
const period = { startDate: "2026-12-01", endDate: "2026-12-07", previousStartDate: "2026-11-24", previousEndDate: "2026-11-30" };
function weeklyReport(evidence: BusinessPerformanceEvidence, overrides: Record<string, unknown> = {}) {
  return { reportType: "weekly", client: { id: "brand", name: "Brand Name", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "PO1234" } }, reportMonth: { year: 2026, month: 12 }, period,
    screenshots: [{ id: "s1", clientId: "brand", reportMonth: { year: 2026, month: 12 }, reportPeriod: { startDate: period.startDate, endDate: period.endDate }, type: "overview", capturedAt: "2026-12-08T12:00:00Z", sourceUrl: "https://www.klaviyo.com/dashboard", width: 1400, height: 735, approved: true, approvedAt: "2026-12-08T12:00:00Z", periodConfirmed: true, storageKey: "k", mimeType: "image/png", byteSize: 1, sha256: "a".repeat(64), sourceProof: createScreenshotSourceProof("overview", period, undefined, null, null, evidence), ...overrides }],
  } as unknown as ReportDraft;
}

describe("weekly date ranges", () => {
  it.each([
    ["2026-12-01", "2026-12-07", "December 1–7, 2026", "Dec 1–7, 2026"],
    ["2026-11-30", "2026-12-06", "November 30 – December 6, 2026", "Nov 30 – Dec 6, 2026"],
    ["2026-12-28", "2027-01-03", "December 28, 2026 – January 3, 2027", "Dec 28, 2026 – Jan 3, 2027"],
    ["2028-02-23", "2028-02-29", "February 23–29, 2028", "Feb 23–29, 2028"],
  ])("%s → %s", (start, end, long, short) => {
    expect(formatWeeklyRange(start, end)).toBe(long);
    expect(formatWeeklyRange(start, end, "short")).toBe(short);
  });
});

describe("weekly summary", () => {
  it("reproduces the reference report's values from the verified Business performance summary", () => {
    const result = weeklySummary(weeklyReport(REFERENCE));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect({ brand: result.summary.brandName, total: result.summary.totalRevenue.formatted, attributed: result.summary.totalAttributedRevenue.formatted, email: result.summary.emailAttributedRevenue.formatted, campaign: result.summary.campaignRevenuePercentage.formatted, flow: result.summary.flowRevenuePercentage.formatted })
      .toEqual({ brand: "Brand Name", total: "$285,275.76", attributed: "$58,865.92", email: "$53,574.70", campaign: "43.78%", flow: "56.22%" });
  });
  it("parses exact displayed percentages only, and computes shares in exact integer hundredths", () => {
    expect(parseDisplayedPercent("43.78%")).toEqual({ raw: "43.78%", value: "43.78", hundredths: 4378 });
    expect(parseDisplayedPercent("5%")?.hundredths).toBe(500);
    for (const bad of ["43.789%", "43.78", "1.2K%", "", "101%"]) expect(parseDisplayedPercent(bad)).toBeNull();
    expect(shareHundredths(2_577_147, 5_886_592)).toBe(4378);
    expect(shareHundredths(1, 0)).toBeNull();
  });
  it("blocks a printed share that disagrees with the verified values, a missing share, and a share pair not adding to 100%", () => {
    const codes = (evidence: BusinessPerformanceEvidence) => { const r = weeklySummary(weeklyReport(evidence)); return r.ok ? [] : r.issues.map(({ code }) => code); };
    expect(codes({ ...REFERENCE, campaignRevenueShare: "45.00%", flowRevenueShare: "55.00%" })).toContain("WEEKLY_SUMMARY_SHARE_INCONSISTENT");
    expect(codes({ ...REFERENCE, campaignRevenueShare: undefined })).toContain("WEEKLY_SUMMARY_SHARE_MISSING");
    expect(codes({ ...REFERENCE, flowRevenueShare: "56.2x%" })).toContain("WEEKLY_SUMMARY_SHARE_MALFORMED");
    expect(codes({ ...REFERENCE, totalAttributedRevenue: null })).toContain("COVER_METRIC_MISSING");
  });
  it("refuses an overview from another client or another week", () => {
    expect(weeklySummary(weeklyReport(REFERENCE, { clientId: "other" })).ok).toBe(false);
    expect(weeklySummary(weeklyReport(REFERENCE, { reportPeriod: { startDate: "2026-11-24", endDate: "2026-11-30" } })).ok).toBe(false);
  });
});

describe("weekly capture contract is separate from monthly", () => {
  it("monthly's capture list and specification are unchanged; weekly-v2 needs exactly four captures", () => {
    const monthlySections = { executive_summary: "required", email_subscriber_growth: "required" } as const;
    expect(REPORT_CAPTURE_SPEC_V1.some(({ key }) => key === "previous_period_overview")).toBe(false);
    expect(reportCaptureTypes({ status: "draft", sections: monthlySections })).toEqual(automaticCaptureTypesForSections(monthlySections));
    expect(reportCaptureTypes({ status: "draft", sections: monthlySections })).not.toContain("previous_period_overview");
    expect(reportCaptureTypes({ reportType: "weekly", status: "draft", sections: {}, weeklyContent: { templateVersion: "tention-weekly-v2", nextWeekPlan: null } })).toEqual(["overview", "previous_period_overview", "top_campaigns", "top_flows"]);
  });
  it("the Previous Week overview proves the previous seven days", () => {
    expect(createScreenshotSourceProof("previous_period_overview", period).expectedPeriod).toEqual({ startDate: "2026-11-24", endDate: "2026-11-30" });
  });
});
