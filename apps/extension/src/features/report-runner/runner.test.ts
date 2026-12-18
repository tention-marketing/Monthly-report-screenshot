import { describe, expect, it } from "vitest";
import { automaticRunSectionsFor, createScreenshotSourceProof as baseProof, isHomeCaptureType, MONTHLY_AUTOMATIC_RUN_SECTIONS, WEEKLY_SECTION_CONFIGURATION, type ReportDraft, type ScreenshotType } from "@tention/report-schema";
import { getAutomaticCapturePlan, getAutomaticResumeQueue, getReportRunnerState } from "./runner.js";

// Home captures carry the Conversion metric Klaviyo Home was verified on; the fixtures' reports use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };
const draft = (screenshots: ReportDraft["screenshots"] = []): ReportDraft => ({
  id: "11111111-1111-4111-8111-111111111111",
  client: { id: "smoke", name: "Smoke Client", timezone: "Asia/Kolkata", currency: null, conversionMetric: { label: "Placed Order", providerMetricId: "Xm1Smk" } },
  reportMonth: { year: 2026, month: 8 },
  period: { startDate: "2026-08-01", endDate: "2026-08-31", previousStartDate: "2026-07-01", previousEndDate: "2026-07-31" },
  status: "draft", version: 1,
  sections: { executive_summary: "required", top_campaigns: "required", top_flows: "required", signup_form: "optional", analysis: "optional" },
  screenshots, validation: { status: "valid", errors: [], warnings: [] },
  createdAt: "2026-09-09T12:00:00.000Z", updatedAt: "2026-09-09T12:00:00.000Z",
});

const approved = (type: "overview" | "top_campaigns" | "top_flows"): ReportDraft["screenshots"][number] => ({
  id: type === "overview" ? "22222222-2222-4222-8222-222222222222" : "33333333-3333-4333-8333-333333333333",
  clientId: "smoke", reportMonth: { year: 2026, month: 8 }, type, capturedAt: "2026-09-09T12:00:00.000Z",
  sourceUrl: "https://www.klaviyo.com", width: 100, height: 100, approved: true, periodConfirmed: true,
  storageKey: "reports/test.png", mimeType: "image/png", byteSize: 10, sha256: "a".repeat(64), approvedAt: "2026-09-09T12:00:00.000Z",
  sourceProof: createScreenshotSourceProof(type, { startDate: "2026-08-01", endDate: "2026-08-31", previousStartDate: "2026-07-01", previousEndDate: "2026-07-31" }),
});

describe("report runner", () => {
  it("chooses the first incomplete required screenshot-backed section", () => {
    const state = getReportRunnerState(draft());
    expect(state.next?.section).toBe("executive_summary");
    expect(state.completed).toBe(0);
  });
  it("advances from the server-returned uploaded report and does not let optional sections block progress", () => {
    const state = getReportRunnerState(draft([approved("overview")]));
    expect(state.next?.section).toBe("top_flows");
    expect(state.required.map(({ section }) => section)).toEqual(["executive_summary", "top_flows", "top_campaigns"]);
  });
  it("resumes the next incomplete required section after an extension reload", () => {
    const reloadedState = getReportRunnerState(draft([approved("overview")]));
    expect(reloadedState.next?.label).toBe("Top 5 Flows");
  });
  it("reports completion only after every required screenshot is approved", () => {
    const state = getReportRunnerState(draft([approved("overview"), approved("top_flows"), approved("top_campaigns")]));
    expect(state).toMatchObject({ completed: 3, isComplete: true, next: null });
  });
  it("treats a persisted old Business Review Overview proof as stale instead of complete", () => {
    const old = approved("overview");
    old.sourceProof = { ...old.sourceProof!, sourceFamily: "business-review", semanticCard: "growth-overview", semanticTab: "summary", sourceIdentity: "business-review|growth-overview|summary" };
    const state = getReportRunnerState(draft([old, approved("top_campaigns")]));
    expect(state.required.find(({ section }) => section === "executive_summary")).toMatchObject({ state: "stale" });
    expect(state).toMatchObject({ completed: 1, next: { section: "executive_summary" }, isComplete: false });
  });
  it("captures both Klaviyo Home sections first, then moves to canonical Business Review rankings", () => {
    const state = getReportRunnerState(draft());
    expect(state.required.slice(0, 3).map(({ section }) => section)).toEqual(["executive_summary", "top_flows", "top_campaigns"]);
    expect(state.next?.section).toBe("executive_summary");
  });
  it("orders all enabled Business Review sections after the Klaviyo Home sections", () => {
    const state = getReportRunnerState({ ...draft(), sections: {
      executive_summary: "required", top_campaigns: "required", top_flows: "required", month_comparison: "required",
      campaign_performance: "required", campaign_metrics: "required", flow_performance: "required", flow_metrics: "required",
    } });
    expect(state.required.map(({ section }) => section)).toEqual([
      "executive_summary", "top_flows", "top_campaigns", "month_comparison",
      "campaign_performance", "campaign_metrics", "flow_performance", "flow_metrics",
    ]);
  });
  it("treats a historical Business Review Top Flows proof as stale", () => {
    const old = approved("top_flows");
    old.sourceProof = { ...old.sourceProof!, sourceFamily: "business-review", semanticCard: "flow-performance", semanticTab: "top-performing", sourceIdentity: "business-review|flow-performance|top-performing" };
    const state = getReportRunnerState(draft([approved("overview"), old, approved("top_campaigns")]));
    expect(state.required.find(({ section }) => section === "top_flows")).toMatchObject({ state: "stale" });
  });
  it("accepts a Klaviyo Home Top performing flows proof as complete", () => {
    expect(approved("top_flows").sourceProof).toMatchObject({ sourceFamily: "klaviyo-home", semanticCard: "top-performing-flows", semanticTab: "default", sourceIdentity: "klaviyo-home|top-performing-flows|default", expectedPeriod: { startDate: "2026-08-01", endDate: "2026-08-31" } });
    const state = getReportRunnerState(draft([approved("overview"), approved("top_flows"), approved("top_campaigns")]));
    expect(state.required.find(({ section }) => section === "top_flows")).toMatchObject({ state: "approved" });
  });
  it("queues all enabled automatic slots in canonical order even when approved and before unrelated manual blockers", () => {
    const report = {
      ...draft([approved("overview"), approved("top_campaigns")]),
      sections: {
        executive_summary: "required", top_campaigns: "required", top_flows: "required", month_comparison: "required",
        campaign_performance: "optional", campaign_metrics: "required", flow_performance: "optional", flow_metrics: "required",
        deliverability: "required", signup_form: "required", welcome_flow: "required",
      },
    } as ReportDraft;
    expect(getAutomaticCapturePlan(report).map(({ section }) => section)).toEqual([
      "executive_summary", "top_flows", "top_campaigns", "month_comparison",
      "campaign_performance", "campaign_metrics", "flow_performance", "flow_metrics", "deliverability",
    ]);
    expect(getAutomaticCapturePlan(report).slice(0, 3).map(({ state }) => state)).toEqual(["approved", "missing", "approved"]);
  });
});

describe("weekly-v2 automatic plan and resume", () => {
  const period = { startDate: "2026-12-08", endDate: "2026-12-14", previousStartDate: "2026-12-01", previousEndDate: "2026-12-07" };
  const weekly = (screenshots: ReportDraft["screenshots"] = []): ReportDraft => ({ ...draft(screenshots), reportType: "weekly", reportMonth: { year: 2026, month: 12 }, period, sections: { ...WEEKLY_SECTION_CONFIGURATION }, weeklyContent: { templateVersion: "tention-weekly-v2", nextWeekPlan: null } });
  const saved = (type: ScreenshotType): ReportDraft["screenshots"][number] => ({
    id: "44444444-4444-4444-8444-444444444444", clientId: "smoke", reportMonth: { year: 2026, month: 12 }, reportPeriod: { startDate: period.startDate, endDate: period.endDate }, type,
    capturedAt: "2026-12-15T12:00:00.000Z", sourceUrl: "https://www.klaviyo.com/dashboard", width: 1403, height: 735, approved: false, approvedAt: null, periodConfirmed: true, captureOrigin: "live_acceptance_import",
    storageKey: "reports/week.png", mimeType: "image/png", byteSize: 10, sha256: "b".repeat(64), sourceProof: createScreenshotSourceProof(type, period),
  });

  it("drift guard: the runner plans exactly the sections the backend's automatic-run contract accepts, in capture order", () => {
    expect(getAutomaticCapturePlan(weekly()).map(({ screenshotType }) => screenshotType)).toEqual(["overview", "previous_period_overview", "top_flows", "top_campaigns"]);
    expect(new Set(getAutomaticCapturePlan(weekly()).map(({ screenshotType }) => screenshotType))).toEqual(new Set(automaticRunSectionsFor(weekly())));
    expect(getAutomaticCapturePlan(weekly()).map(({ label }) => label)).toEqual(["Overview - Current Week", "Overview - Previous Week", "Top Flows", "Top Campaigns"]);
  });

  it("resumes at Previous Week when Current Week is already saved: Current Week is never recaptured", () => {
    const queue = getAutomaticResumeQueue(weekly([saved("overview")]));
    expect(queue.map(({ screenshotType }) => screenshotType)).toEqual(["previous_period_overview", "top_flows", "top_campaigns"]);
    expect(getAutomaticCapturePlan(weekly([saved("overview")])).find(({ screenshotType }) => screenshotType === "overview")?.state).toBe("unapproved");
  });

  it("Monthly plans are unchanged and never include Previous Week", () => {
    const plan = getAutomaticCapturePlan(draft()).map(({ screenshotType }) => screenshotType);
    expect(plan).toEqual(["overview", "top_flows", "top_campaigns"]);
    expect(plan.every((type) => (MONTHLY_AUTOMATIC_RUN_SECTIONS as readonly string[]).includes(type!))).toBe(true);
    expect(plan).not.toContain("previous_period_overview");
  });

  describe("one conversion metric per report: Klaviyo Home captures under another or an unverified metric are recaptured", () => {
    const under = (type: ScreenshotType, label: string | null): ReportDraft["screenshots"][number] => {
      const shot = saved(type); const proof = baseProof(type, period);
      return { ...shot, id: type === "overview" ? "55555555-5555-4555-8555-555555555555" : type === "previous_period_overview" ? "66666666-6666-4666-8666-666666666666" : "77777777-7777-4777-8777-777777777777", sha256: (type === "overview" ? "c" : type === "previous_period_overview" ? "d" : "e").repeat(64), sourceProof: label ? { ...proof, conversionMetric: { label } } : proof };
    };
    it("Adept weekly: Current + Previous Week taken under Checkout Success are recaptured, then Top Flows and Top Campaigns", () => {
      const report = weekly([under("overview", "Checkout Success"), under("previous_period_overview", "Checkout Success")]);
      expect(getAutomaticResumeQueue(report).map(({ screenshotType, state }) => [screenshotType, state])).toEqual([
        ["overview", "stale"], ["previous_period_overview", "stale"], ["top_flows", "missing"], ["top_campaigns", "missing"],
      ]);
    });
    it("Home captures saved before the metric was verified (no metric recorded) are recaptured too", () => {
      const report = weekly([under("overview", null), under("previous_period_overview", null), under("top_flows", null)]);
      expect(getAutomaticResumeQueue(report).map(({ screenshotType }) => screenshotType)).toEqual(["overview", "previous_period_overview", "top_flows", "top_campaigns"]);
    });
    it("Home captures under the report's metric are kept (case and spacing never matter); non-Home sections are unaffected", () => {
      const report = weekly([under("overview", "placed  order"), under("previous_period_overview", "Placed Order"), under("top_flows", "PLACED ORDER")]);
      expect(getAutomaticResumeQueue(report).map(({ screenshotType }) => screenshotType)).toEqual(["top_campaigns"]);
    });
    it("a report created before metric snapshots uses Client Setup's metric, never a default", () => {
      const legacy = { ...weekly([under("overview", "Placed Order"), under("previous_period_overview", "Placed Order")]), client: { ...weekly().client, conversionMetric: null } };
      expect(getAutomaticResumeQueue(legacy, "Placed Order").map(({ screenshotType }) => screenshotType)).toEqual(["top_flows", "top_campaigns"]);
      expect(getAutomaticResumeQueue(legacy, "Checkout Success").map(({ screenshotType }) => screenshotType)).toEqual(["overview", "previous_period_overview", "top_flows", "top_campaigns"]);
      expect(getAutomaticResumeQueue(legacy).map(({ screenshotType }) => screenshotType)).toEqual(["overview", "previous_period_overview", "top_flows", "top_campaigns"]);
    });
  });
});
