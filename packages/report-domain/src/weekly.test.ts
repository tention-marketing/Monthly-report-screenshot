import { describe, expect, it } from "vitest";
import { createScreenshotSourceProof as baseProof, isHomeCaptureType, type ReportDraft, type ScreenshotRecord } from "@tention/report-schema";
// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' reports use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };
import {
  createReportDraft, createWeeklyReportDraft, InMemoryReportDraftRepository, reportIdentityKey, ReportDomainError,
  upsertScreenshotMetadata, upsertScreenshotMetadataBatch, validateReportDraft, setWeeklyNextWeekPlan, withCurrentWeeklyTemplate,
} from "./index.js";

const now = new Date("2026-12-14T15:00:00Z");
const client = { id: "club-furniture", name: "Club Furniture", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "PO1234" } };
const weekId = "33333333-3333-4333-8333-333333333333";

function week(start = "2026-12-07", id = weekId): ReportDraft {
  return createWeeklyReportDraft({ client, periodStart: start, sections: { executive_summary: "required" } }, { now, id });
}
function overviewFor(report: ReportDraft, overrides: Partial<ScreenshotRecord> = {}): ScreenshotRecord {
  return {
    id: "shot-1", clientId: report.client.id, reportMonth: report.reportMonth, reportPeriod: { startDate: report.period.startDate, endDate: report.period.endDate },
    type: "overview", capturedAt: now.toISOString(), sourceUrl: "https://www.klaviyo.com/dashboard", width: 1440, height: 720,
    approved: true, approvedAt: now.toISOString(), periodConfirmed: true, storageKey: `reports/${report.id}/overview/a.png`, mimeType: "image/png",
    byteSize: 100, sha256: "a".repeat(64), sourceProof: createScreenshotSourceProof("overview", report.period), ...overrides,
  };
}

describe("weekly report drafts", () => {
  it("stores report type, exact seven-day period, previous seven days, and only a start-month bucket", () => {
    const report = week();
    expect(report.reportType).toBe("weekly");
    expect(report.period).toEqual({ startDate: "2026-12-07", endDate: "2026-12-13", previousStartDate: "2026-11-30", previousEndDate: "2026-12-06" });
    expect(report.reportMonth).toEqual({ year: 2026, month: 12 });
    // Weekly-v2 contract: exactly the four weekly captures, never Monthly's sections.
    expect(report.validation.errors.map(({ code, screenshotType }) => `${code}:${screenshotType}`).sort()).toEqual(["overview", "previous_period_overview", "top_campaigns", "top_flows"].map((type) => `REQUIRED_SCREENSHOT_MISSING:${type}`));
    expect(report.weeklyContent).toEqual({ templateVersion: "tention-weekly-v2", nextWeekPlan: null });
  });

  it.each([["Tuesday", "2026-12-08", "2026-12-14"], ["Sunday", "2026-11-29", "2026-12-05"]])("accepts a %s start", (_day, start, end) => {
    expect(createWeeklyReportDraft({ client, periodStart: start, periodEnd: end, sections: {} }, { now: new Date("2026-12-20T12:00:00Z") }).period.endDate).toBe(end);
  });

  it("rejects an end date that does not make exactly seven days", () => {
    expect(() => createWeeklyReportDraft({ client, periodStart: "2026-12-07", periodEnd: "2026-12-14", sections: {} }, { now }))
      .toThrow(expect.objectContaining({ code: "INVALID_WEEKLY_PERIOD" }));
    expect(() => createWeeklyReportDraft({ client, periodStart: "2026-02-30", sections: {} }, { now })).toThrow(ReportDomainError);
  });

  it("blocks a week that is not over in the client's timezone", () => {
    // Dec 14 15:00Z: Dec 8–14 is still in progress in New York.
    const inProgress = createWeeklyReportDraft({ client, periodStart: "2026-12-08", sections: {} }, { now });
    expect(inProgress.validation.errors.map(({ code }) => code)).toContain("REPORT_PERIOD_INCOMPLETE");
    // Dec 14 03:00Z is still Dec 13 in New York: Dec 7–13 has not ended there yet.
    const earlyUtc = createWeeklyReportDraft({ client, periodStart: "2026-12-07", sections: {} }, { now: new Date("2026-12-14T03:00:00Z") });
    expect(earlyUtc.validation.errors.map(({ code }) => code)).toContain("REPORT_PERIOD_INCOMPLETE");
    expect(week().validation.errors.map(({ code }) => code)).not.toContain("REPORT_PERIOD_INCOMPLETE");
  });

  it("rejects a stored weekly period that was tampered with (not seven days, wrong comparison)", () => {
    const report = week();
    const stretched = { ...report, period: { ...report.period, endDate: "2026-12-14" } };
    expect(validateReportDraft(stretched, { now }).errors.map(({ code }) => code)).toContain("REPORT_PERIOD_MISMATCH");
    const monthlyComparison = { ...report, period: { ...report.period, previousStartDate: "2026-11-01", previousEndDate: "2026-11-30" } };
    expect(validateReportDraft(monthlyComparison, { now }).errors.map(({ code }) => code)).toContain("REPORT_PERIOD_MISMATCH");
  });

  it("accepts a capture made for this exact week", () => {
    const report = week();
    const updated = upsertScreenshotMetadata(report, overviewFor(report), "overview", { now });
    expect(updated.validation.errors.filter(({ code }) => code !== "REQUIRED_SCREENSHOT_MISSING")).toEqual([]);
    expect(updated.validation.errors.map(({ screenshotType }) => screenshotType)).not.toContain("overview");
  });

  describe("one conversion metric per report: Klaviyo Home captures (Current Week, Previous Week, Top Flows)", () => {
    const under = (report: ReportDraft, type: "overview" | "previous_period_overview" | "top_flows", metric: string | null, index: number): ScreenshotRecord => {
      const proof = baseProof(type, report.period);
      return overviewFor(report, { id: `shot-${index}`, type, sha256: String(index).repeat(64), storageKey: `reports/${report.id}/${type}/a.png`, sourceProof: metric ? { ...proof, conversionMetric: { label: metric } } : proof });
    };
    const homeErrors = (report: ReportDraft) => report.validation.errors.filter(({ code }) => code === "SCREENSHOT_CONVERSION_METRIC_MISMATCH" || code === "MIXED_CONVERSION_METRIC_CAPTURES").map(({ code, screenshotType }) => `${code}:${screenshotType ?? "report"}`).sort();

    it("MIXED: Current Week under Placed Order and Previous Week under Checkout Success blocks the report", () => {
      const report = week();
      const updated = upsertScreenshotMetadataBatch(report, [under(report, "overview", "Placed Order", 1), under(report, "previous_period_overview", "Checkout Success", 2), under(report, "top_flows", "Placed Order", 3)], { now });
      expect(homeErrors(updated)).toEqual(["MIXED_CONVERSION_METRIC_CAPTURES:report", "SCREENSHOT_CONVERSION_METRIC_MISMATCH:previous_period_overview"]);
      expect(updated.validation.status).not.toBe("valid");
    });

    it("all Home captures under the report's other metric: each is rejected even though they agree with one another", () => {
      const report = week();
      const updated = upsertScreenshotMetadataBatch(report, [under(report, "overview", "Checkout Success", 1), under(report, "previous_period_overview", "Checkout Success", 2)], { now });
      expect(homeErrors(updated)).toEqual(["SCREENSHOT_CONVERSION_METRIC_MISMATCH:overview", "SCREENSHOT_CONVERSION_METRIC_MISMATCH:previous_period_overview"]);
    });

    it("Home captures saved before the metric was verified are not trusted", () => {
      const report = week();
      const updated = upsertScreenshotMetadata(report, under(report, "overview", null, 1), "overview", { now });
      expect(homeErrors(updated)).toEqual(["SCREENSHOT_CONVERSION_METRIC_MISMATCH:overview"]);
    });

    it("every Home capture under the report's own metric: no metric error", () => {
      const report = week();
      const updated = upsertScreenshotMetadataBatch(report, [under(report, "overview", "Placed Order", 1), under(report, "previous_period_overview", "Placed Order", 2), under(report, "top_flows", "Placed Order", 3)], { now });
      expect(homeErrors(updated)).toEqual([]);
    });
  });

  it("refuses a capture made for another week in the same month, or without its week", () => {
    const report = week();
    const otherWeek = week("2026-12-01", "44444444-4444-4444-8444-444444444444");
    const foreign = overviewFor(otherWeek);
    expect(() => upsertScreenshotMetadata(report, foreign, "overview", { now })).toThrow(expect.objectContaining({ code: "SCREENSHOT_PERIOD_MISMATCH" }));
    expect(() => upsertScreenshotMetadataBatch(report, [foreign], { now })).toThrow(expect.objectContaining({ code: "SCREENSHOT_PERIOD_MISMATCH" }));
    const { reportPeriod: _omitted, ...unstamped } = overviewFor(report);
    expect(() => upsertScreenshotMetadata(report, unstamped, "overview", { now })).toThrow(expect.objectContaining({ code: "SCREENSHOT_PERIOD_MISMATCH" }));
  });

  it("refuses a capture whose source proof shows a monthly period", () => {
    const report = week();
    const monthlyProof = createScreenshotSourceProof("overview", { startDate: "2026-12-01", endDate: "2026-12-31", previousStartDate: "2026-11-01", previousEndDate: "2026-11-30" });
    const updated = upsertScreenshotMetadata(report, overviewFor(report, { sourceProof: monthlyProof }), "overview", { now });
    expect(updated.validation.errors.map(({ code }) => code)).toContain("SCREENSHOT_SOURCE_PERIOD_MISMATCH");
  });

  it("refuses another client's capture", () => {
    const report = week();
    expect(() => upsertScreenshotMetadata(report, overviewFor(report, { clientId: "club-furniture-outlet" }), "overview", { now })).toThrow(expect.objectContaining({ code: "SCREENSHOT_CLIENT_MISMATCH" }));
  });

  it("never lets a weekly-stamped capture into a monthly report", () => {
    const monthly = createReportDraft({ client, reportMonth: { year: 2026, month: 11 }, sections: { executive_summary: "required" } }, { now });
    const shot = { ...overviewFor(week()), reportMonth: { year: 2026, month: 11 }, reportPeriod: { startDate: "2026-11-01", endDate: "2026-11-30" }, sourceProof: createScreenshotSourceProof("overview", monthly.period) };
    expect(() => upsertScreenshotMetadata(monthly, shot, "overview", { now })).toThrow(expect.objectContaining({ code: "SCREENSHOT_PERIOD_MISMATCH" }));
  });
});

describe("report identity", () => {
  it("is client + month for monthly and client + exact dates for weekly", async () => {
    const repository = new InMemoryReportDraftRepository();
    await repository.create(week());
    await expect(repository.create(week("2026-12-07", "55555555-5555-4555-8555-555555555555"))).rejects.toMatchObject({ code: "REPORT_DRAFT_ALREADY_EXISTS" });
    // Another week in the same month, and a monthly report for that month, are separate reports.
    await repository.create(week("2026-12-01", "66666666-6666-4666-8666-666666666666"));
    await repository.create(createReportDraft({ client, reportMonth: { year: 2026, month: 11 }, sections: {} }, { now, id: "77777777-7777-4777-8777-777777777777" }));
    await repository.create(createWeeklyReportDraft({ client, periodStart: "2026-11-01", sections: {} }, { now, id: "88888888-8888-4888-8888-888888888888" }));
    // Same week for another client is another report.
    await repository.create(createWeeklyReportDraft({ client: { ...client, id: "autoledtech" }, periodStart: "2026-12-07", sections: {} }, { now, id: "99999999-9999-4999-8999-999999999999" }));
    expect((await repository.list()).length).toBe(5);
    expect(reportIdentityKey(week())).toBe(JSON.stringify(["weekly", "club-furniture", "2026-12-07", "2026-12-13"]));
  });

  it("keeps monthly drafts free of any weekly field, so their stored JSON is unchanged", () => {
    const monthly = createReportDraft({ client, reportMonth: { year: 2026, month: 11 }, sections: {} }, { now });
    expect("reportType" in monthly).toBe(false);
    expect(reportIdentityKey(monthly)).toBe(JSON.stringify(["monthly", "club-furniture", 2026, 11]));
  });
});

describe("weekly drafts from a Week Ending", () => {
  const ny = { id: "club-furniture", name: "Club Furniture", timezone: "America/New_York", currency: "USD" };
  it("derives Dec 7–13 (and Nov 30–Dec 6) from Week Ending Dec 13", () => {
    const report = createWeeklyReportDraft({ client: ny, periodEnd: "2026-12-13", sections: {} }, { now: new Date("2026-12-14T15:00:00Z") });
    expect(report.period).toEqual({ startDate: "2026-12-07", endDate: "2026-12-13", previousStartDate: "2026-11-30", previousEndDate: "2026-12-06" });
    expect(report.validation.errors.filter(({ code }) => code !== "REQUIRED_SCREENSHOT_MISSING")).toEqual([]);
  });
  it.each([
    ["the client's in-progress day", "2026-12-14", "2026-12-14T15:00:00Z"],
    ["a future date", "2026-12-20", "2026-12-14T15:00:00Z"],
    ["Dec 13 while it is still Dec 13 in New York (already Dec 14 in India)", "2026-12-13", "2026-12-14T03:00:00Z"],
  ])("blocks %s", (_label, end, at) => {
    const report = createWeeklyReportDraft({ client: ny, periodEnd: end, sections: {} }, { now: new Date(at) });
    expect(report.validation.errors.map(({ code }) => code)).toContain("REPORT_PERIOD_INCOMPLETE");
  });
  it("rejects a start and end that are not exactly seven days, and an impossible Week Ending", () => {
    expect(() => createWeeklyReportDraft({ client: ny, periodStart: "2026-12-06", periodEnd: "2026-12-13", sections: {} }, { now })).toThrow(expect.objectContaining({ code: "INVALID_WEEKLY_PERIOD" }));
    expect(() => createWeeklyReportDraft({ client: ny, periodEnd: "2026-02-30", sections: {} }, { now })).toThrow(expect.objectContaining({ code: "INVALID_WEEKLY_PERIOD" }));
    expect(() => createWeeklyReportDraft({ client: ny, sections: {} }, { now })).toThrow(expect.objectContaining({ code: "INVALID_WEEKLY_PERIOD" }));
  });
});

describe("weekly-v2 contract, plan and cross-client/period safety", () => {
  it("rejects a capture from another client or another week", () => {
    const report = week();
    expect(() => upsertScreenshotMetadata(report, overviewFor(report, { clientId: "club-furniture-outlet" }), "overview", { now })).toThrow(/another client/);
    // A stored record from another client (e.g. copied data) still fails validation.
    expect(validateReportDraft({ ...report, screenshots: [overviewFor(report, { clientId: "club-furniture-outlet" })] }, { now }).errors.map(({ code }) => code)).toContain("SCREENSHOT_CLIENT_MISMATCH");
    expect(() => upsertScreenshotMetadata(report, overviewFor(report, { reportPeriod: { startDate: "2026-11-30", endDate: "2026-12-06" } }), "overview", { now })).toThrow(ReportDomainError);
  });
  it("sets, trims and clears the optional Next week's Plan; refuses monthly and generated reports", () => {
    const report = week();
    const planned = setWeeklyNextWeekPlan(report, "  Send the gift guide  ", { now });
    expect(planned.weeklyContent?.nextWeekPlan).toBe("Send the gift guide");
    expect(planned.version).toBe(report.version + 1);
    expect(setWeeklyNextWeekPlan(planned, "", { now }).weeklyContent?.nextWeekPlan).toBeNull();
    expect(() => setWeeklyNextWeekPlan({ ...report, status: "generated" }, "x", { now })).toThrow(/before the weekly report is generated/);
    const monthly = createReportDraft({ client, reportMonth: { year: 2026, month: 11 }, sections: {} }, { now });
    expect(() => setWeeklyNextWeekPlan(monthly, "x", { now })).toThrow(/weekly reports only/);
  });
  it("a weekly report without stored weekly content is weekly-v1 history only when generated", () => {
    const { weeklyContent: _none, ...legacy } = week();
    expect(withCurrentWeeklyTemplate(legacy as ReportDraft).weeklyContent?.templateVersion).toBe("tention-weekly-v2");
    expect(withCurrentWeeklyTemplate({ ...legacy, status: "generated" } as ReportDraft).weeklyContent).toBeUndefined();
  });
});
