import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository } from "@tention/report-domain";
import { clientReportTargetsInputSchema, createScreenshotSourceProof as baseProof, isHomeCaptureType, type ReportDraft, type ScreenshotType } from "@tention/report-schema";
import { buildApp } from "./app.js";
import { InMemoryPdfArtifactStorage } from "./storage/pdf-artifact-storage.js";
import { InMemoryScreenshotStorage } from "./storage/screenshot-storage.js";
import { GoogleDrivePdfDelivery } from "./delivery/google-drive-delivery.js";
import { PREVIOUS_WEEK_EVIDENCE, SUMMARY_EVIDENCE, WEEKLY_SUMMARY_EVIDENCE } from "./test-support/business-performance.js";
import { FakeDrive, FOLDER, GOOGLE_DOC, ROOT } from "./test-support/fake-drive.js";

// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' clients use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

/**
 * Weekly reports end to end through the real API: creation and identity, capture saving, automatic generation, the
 * weekly template, the Drive hierarchy and Google Doc, and that monthly reports beside them are untouched.
 */
const NOW = new Date("2026-12-14T15:00:00Z"); // Monday afternoon in New York: Dec 7–13 is complete, Dec 8–14 is not.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9J5c0AAAAASUVORK5CYII=", "base64");
const renderedPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const CLIENT = { id: "club-furniture" };
let app: FastifyInstance;
let drive: FakeDrive;
let renderer: { render: ReturnType<typeof vi.fn>; close: () => Promise<void> };
let repository: InMemoryReportDraftRepository;

async function start(options: { withDrive?: boolean } = {}) {
  const targets = new InMemoryClientReportTargetsRepository();
  await targets.save("club-furniture", clientReportTargetsInputSchema.parse({ profile: { name: "Club Furniture", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "KyqTnx" }, sections: null } }), NOW);
  await targets.save("club-furniture-outlet", clientReportTargetsInputSchema.parse({ profile: { name: "Club Furniture Outlet", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "Other1" }, sections: null } }), NOW);
  drive = new FakeDrive();
  const delivery = options.withDrive ? new GoogleDrivePdfDelivery({ clientId: "c", clientSecret: "s", refreshToken: "r", rootFolderId: ROOT }, drive.fetch as unknown as typeof fetch, drive.now) : null;
  renderer = { render: vi.fn().mockResolvedValue(renderedPdf), close: async () => undefined };
  repository = new InMemoryReportDraftRepository();
  app = buildApp({ requireClientSetupReady: false, now: () => new Date(NOW), repository, clientReportTargetsRepository: targets, screenshotStorage: new InMemoryScreenshotStorage(), pdfArtifactStorage: new InMemoryPdfArtifactStorage(), pdfRenderer: renderer, pdfDriveDelivery: delivery, googleDocSync: delivery });
}
afterEach(async () => app?.close());

const createWeekly = (periodStart: string, extra: Record<string, unknown> = {}, client = CLIENT) => app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client, reportType: "weekly", periodStart, sections: { executive_summary: "required" }, ...extra } });
const createMonthly = (month: number) => app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportMonth: { year: 2026, month }, sections: { executive_summary: "required" } } });
/** The weekly-v2 contract, in capture order. */
const WEEK_CAPTURES = ["overview", "previous_period_overview", "top_campaigns", "top_flows"] as const satisfies readonly ScreenshotType[];
function weeklyProof(type: ScreenshotType, period: ReportDraft["period"], overviewEvidence = WEEKLY_SUMMARY_EVIDENCE) {
  return createScreenshotSourceProof(type, period, undefined,
    type === "top_campaigns" ? { accountIdentity: "Club Furniture", clientTimezone: "America/New_York", visibleMetricLabel: "Placed Order", rankingMethod: "complete-result-set", eligibleRowCount: 1, includedRowCount: 1, rows: [{ name: "Campaign", type: "Email", status: "Sent", sendDate: period.startDate, openRate: "10%", clickRate: "1%", placedOrderValue: 1 }] } : null,
    null, type === "overview" ? overviewEvidence : type === "previous_period_overview" ? PREVIOUS_WEEK_EVIDENCE : null);
}
function saveAutomatic(report: ReportDraft, type: ScreenshotType = "overview", headers: Record<string, string> = {}, proofPeriod = report.period, proof = weeklyProof(type, proofPeriod)) {
  return app.inject({ method: "PUT", url: `/api/v1/report-drafts/${report.id}/screenshots/${type}/automatic-image`, payload: Buffer.concat([PNG, Buffer.from(type)]), headers: {
    "content-type": "image/png", "x-expected-version": String(report.version), "x-period-confirmed": "true", "x-source-url": type === "top_campaigns" ? "https://www.klaviyo.com/omnicampaigns" : "https://www.klaviyo.com/dashboard",
    "x-capture-proof": JSON.stringify(proof),
    "x-expected-client-id": report.client.id, "x-expected-report-month": `${report.reportMonth.year}-${String(report.reportMonth.month).padStart(2, "0")}`,
    "x-expected-report-type": "weekly", "x-expected-period-start": report.period.startDate, "x-expected-period-end": report.period.endDate, ...headers,
  } });
}
/** Saves the four weekly-v2 captures; the report is then complete (no Monthly section is needed). */
async function captureWeek(report: ReportDraft): Promise<ReportDraft> {
  let current = report;
  for (const type of WEEK_CAPTURES) {
    const response = await saveAutomatic(current, type);
    expect(response.statusCode, `${type}: ${response.body}`).toBe(200);
    current = response.json().report as ReportDraft;
  }
  return current;
}
const savePlan = (report: ReportDraft, nextWeekPlan: string | null) => app.inject({ method: "PUT", url: `/api/v1/report-drafts/${report.id}/weekly-plan`, payload: { expectedVersion: report.version, nextWeekPlan } });
const autoGenerate = (report: ReportDraft, payload: Record<string, unknown> = { expectedPeriod: { startDate: report.period.startDate, endDate: report.period.endDate } }) =>
  app.inject({ method: "POST", url: `/api/v1/report-drafts/${report.id}/auto-generate`, payload: { expectedVersion: report.version, ...payload } });

describe("weekly report creation and identity", () => {
  it.each([
    ["Monday", "2026-12-07", "2026-12-13", "2026-11-30", "2026-12-06"],
    ["Tuesday", "2026-12-01", "2026-12-07", "2026-11-24", "2026-11-30"],
    ["Sunday", "2026-11-29", "2026-12-05", "2026-11-22", "2026-11-28"],
  ])("creates a %s-start week with the previous seven days as comparison", async (_day, first, end, previousStart, previousEnd) => {
    await start();
    const response = await createWeekly(first);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ reportType: "weekly", client: { id: "club-furniture", name: "Club Furniture", timezone: "America/New_York", currency: "USD" }, period: { startDate: first, endDate: end, previousStartDate: previousStart, previousEndDate: previousEnd } });
  });

  it("rejects an end date that does not make exactly seven days, and an unfinished week", async () => {
    await start();
    expect((await createWeekly("2026-12-07", { periodEnd: "2026-12-14" })).json()).toMatchObject({ error: "INVALID_WEEKLY_PERIOD" });
    expect((await createWeekly("2026-12-07", { periodEnd: "2026-12-13" })).statusCode).toBe(201);
    expect((await createWeekly("2026-12-08")).json()).toMatchObject({ error: "REPORT_PERIOD_INCOMPLETE" });
    expect((await createWeekly("2026-02-30")).statusCode).toBe(400);
    // A weekly request cannot smuggle in a month, nor a monthly request a week.
    expect((await app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportType: "weekly", periodStart: "2026-12-01", reportMonth: { year: 2026, month: 12 }, sections: {} } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportType: "monthly", periodStart: "2026-12-01", reportMonth: { year: 2026, month: 11 }, sections: {} } })).statusCode).toBe(400);
  });

  it("refuses a second report for the same client and week, but keeps monthly and other weeks and clients separate", async () => {
    await start();
    expect((await createWeekly("2026-12-07")).statusCode).toBe(201);
    expect((await createWeekly("2026-12-07")).json()).toMatchObject({ error: "REPORT_DRAFT_ALREADY_EXISTS" });
    expect((await createWeekly("2026-12-01")).statusCode).toBe(201);
    expect((await createMonthly(11)).statusCode).toBe(201);
    expect((await createWeekly("2026-12-07", {}, { id: "club-furniture-outlet" })).statusCode).toBe(201);
    const list = async (query: string) => (await app.inject({ method: "GET", url: `/api/v1/report-drafts?${query}` })).json() as ReportDraft[];
    expect((await list("clientId=club-furniture")).length).toBe(3);
    expect((await list("clientId=club-furniture&reportType=weekly")).map(({ period }) => period.startDate).sort()).toEqual(["2026-12-01", "2026-12-07"]);
    expect((await list("clientId=club-furniture&reportType=monthly")).map(({ reportMonth }) => reportMonth)).toEqual([{ year: 2026, month: 11 }]);
    expect((await list("clientId=club-furniture&reportType=weekly&periodStart=2026-12-07&periodEnd=2026-12-13")).length).toBe(1);
    expect((await list("limit=2")).length).toBe(2);
    // Monthly reports are returned exactly as before: no weekly field appears on them.
    expect("reportType" in (await list("reportType=monthly"))[0]!).toBe(false);
  });
});

describe("weekly report by Week Ending (backward-looking)", () => {
  const createEnding = (periodEnd: string, extra: Record<string, unknown> = {}) => app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportType: "weekly", periodEnd, sections: { executive_summary: "required" }, ...extra } });
  it("Week Ending Dec 13 stores Dec 7–13 compared with Nov 30–Dec 6", async () => {
    await start();
    const response = await createEnding("2026-12-13");
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ reportType: "weekly", period: { startDate: "2026-12-07", endDate: "2026-12-13", previousStartDate: "2026-11-30", previousEndDate: "2026-12-06" } });
  });
  it("an older Week Ending is allowed: Dec 6 → Nov 30–Dec 6", async () => {
    await start();
    expect((await createEnding("2026-12-06")).json()).toMatchObject({ period: { startDate: "2026-11-30", endDate: "2026-12-06", previousStartDate: "2026-11-23", previousEndDate: "2026-11-29" } });
  });
  it.each([["today in the client's timezone", "2026-12-14"], ["a future date", "2026-12-21"]])("the backend refuses %s, whatever the UI allowed", async (_label, end) => {
    await start();
    const response = await createEnding(end);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("REPORT_PERIOD_INCOMPLETE");
  });
  it("refuses a start/end pair that is not exactly seven days, and an empty week", async () => {
    await start();
    expect((await createEnding("2026-12-13", { periodStart: "2026-12-06" })).json().error).toBe("INVALID_WEEKLY_PERIOD");
    expect((await app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportType: "weekly", sections: {} } })).statusCode).toBe(400);
  });
  it("the same Week Ending twice is one report", async () => {
    await start();
    expect((await createEnding("2026-12-13")).statusCode).toBe(201);
    expect((await createEnding("2026-12-13")).json().error).toBe("REPORT_DRAFT_ALREADY_EXISTS");
    expect((await createWeekly("2026-12-07")).json().error).toBe("REPORT_DRAFT_ALREADY_EXISTS");
  });
});

describe("weekly capture saving", () => {
  it("saves a capture for this exact week and stamps it with the week", async () => {
    await start();
    const report = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const saved = await saveAutomatic(report);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ reportType: "weekly", period: { startDate: "2026-12-07", endDate: "2026-12-13" } });
    expect(saved.json().report.screenshots[0]).toMatchObject({ clientId: "club-furniture", reportPeriod: { startDate: "2026-12-07", endDate: "2026-12-13" }, approved: false });
  });

  it.each([
    ["another week", { "x-expected-period-start": "2026-11-30", "x-expected-period-end": "2026-12-06" }, "REPORT_PERIOD_MISMATCH"],
    ["no week at all", { "x-expected-period-start": "", "x-expected-period-end": "" }, "INVALID_REQUEST"],
    ["a monthly capture", { "x-expected-report-type": "monthly" }, "REPORT_TYPE_MISMATCH"],
    ["another client", { "x-expected-client-id": "club-furniture-outlet" }, "REPORT_CLIENT_MISMATCH"],
  ])("refuses a capture made for %s", async (_label, headers, code) => {
    await start();
    const report = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const response = await saveAutomatic(report, "overview", headers);
    expect(response.json().error).toBe(code);
    expect((await app.inject({ method: "GET", url: `/api/v1/report-drafts/${report.id}` })).json().screenshots).toEqual([]);
  });

  it("refuses a capture whose Klaviyo proof shows the calendar month instead of the week", async () => {
    await start();
    const report = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const response = await saveAutomatic(report, "overview", {}, { startDate: "2026-12-01", endDate: "2026-12-31", previousStartDate: "2026-11-01", previousEndDate: "2026-11-30" });
    expect(response.json().error).toBe("REPORT_PERIOD_NOT_CONFIRMED");
  });

  it("never lets a monthly report accept a capture labelled weekly", async () => {
    await start();
    const monthly = (await createMonthly(11)).json() as ReportDraft;
    const response = await saveAutomatic(monthly);
    expect(response.json().error).toBe("REPORT_TYPE_MISMATCH");
  });
});

describe("weekly final report", () => {
  async function generatedWeek(plan?: string) {
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    let saved = await captureWeek(created);
    if (plan !== undefined) saved = (await savePlan(saved, plan)).json() as ReportDraft;
    const response = await autoGenerate(saved);
    return { created, response };
  }

  it("generates with the weekly-v2 template: summary, overview (previous + current week), top campaigns, top flows, plan; nothing monthly", async () => {
    await start();
    const { response } = await generatedWeek();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ report: { status: "generated", reportType: "weekly", weeklyContent: { templateVersion: "tention-weekly-v2", nextWeekPlan: null } }, artifact: { templateVersion: "tention-weekly-v2" } });
    const [html, page] = renderer.render.mock.calls[0]! as [string, unknown];
    expect(page).toEqual({ format: "Letter", landscape: false });
    expect(html).toContain('data-report-layout="tention-weekly-v2"');
    expect(html).toContain("<h1>Weekly Performance Report, December 7–13, 2026</h1>");
    expect(html).toMatch(/data-summary-field="brandName"><dt>Brand:<\/dt><dd>Club Furniture<\/dd>/);
    expect(html).toMatch(/data-summary-field="totalRevenue"><dt>Total Revenue:<\/dt><dd>\$584,032\.35<\/dd>/);
    expect(html).toMatch(/data-summary-field="totalAttributedRevenue"><dt>Total Attributed Revenue:<\/dt><dd>\$173,849\.26<\/dd>/);
    expect(html).toMatch(/data-summary-field="emailAttributedRevenue"><dt>Email Attributed Revenue:<\/dt><dd>\$156,674\.44<\/dd>/);
    expect(html).toMatch(/data-summary-field="campaignRevenuePercentage"><dt>Total Revenue from Campaigns \(%\):<\/dt><dd>32\.52%<\/dd>/);
    expect(html).toMatch(/data-summary-field="flowRevenuePercentage"><dt>Total Revenue from Flows \(%\):<\/dt><dd>67\.48%<\/dd>/);
    expect([...html.matchAll(/data-weekly-section="(\w+)"/g)].map(([, key]) => key)).toEqual(["summary", "overview", "topCampaigns", "topFlows", "nextWeekPlan"]);
    expect(html).toContain('data-evidence="previous_period_overview" data-period="2026-11-30..2026-12-06"><figcaption><strong>Previous Week</strong><span>November 30 – December 6, 2026</span>');
    expect(html).toContain('data-evidence="overview" data-period="2026-12-07..2026-12-13"><figcaption><strong>Current Week</strong><span>December 7–13, 2026</span>');
    expect(html).toContain('data-evidence="top_campaigns"');
    expect(html).toContain('data-evidence="top_flows"');
    expect(html).toContain("Next week&#39;s Plan:");
    expect(html).toContain('data-plan="empty"');
    expect(html).not.toMatch(/Monthly|Month Comparison|Deliverability|Subscriber Growth|Campaign Performance|Reporting Period|WEEKLY PERFORMANCE REPORT/);
  });

  it("renders the account manager's Next week's Plan, and an empty plan never blocks generation", async () => {
    await start();
    const { response } = await generatedWeek("Launch the holiday gift guide.\n\nTest a new welcome offer.");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().report.weeklyContent).toEqual({ templateVersion: "tention-weekly-v2", nextWeekPlan: "Launch the holiday gift guide.\n\nTest a new welcome offer." });
    const html = renderer.render.mock.calls[0]![0] as string;
    expect(html).toContain('<div class="plan" data-plan="provided"><p>Launch the holiday gift guide.</p><p>Test a new welcome offer.</p></div>');
  });

  it("edits the plan only on weekly reports and only before generation; blank text clears it", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const withPlan = (await savePlan(created, "  Plan A  ")).json() as ReportDraft;
    expect(withPlan.weeklyContent).toEqual({ templateVersion: "tention-weekly-v2", nextWeekPlan: "Plan A" });
    const cleared = (await savePlan(withPlan, "   ")).json() as ReportDraft;
    expect(cleared.weeklyContent?.nextWeekPlan).toBeNull();
    expect((await savePlan(created, "stale")).json().error).toBe("REPORT_VERSION_CONFLICT");
    const generated = (await autoGenerate(await captureWeek(cleared))).json().report as ReportDraft;
    const locked = await savePlan(generated, "too late");
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error).toBe("WEEKLY_CONTENT_INVALID");
    const monthly = (await createMonthly(11)).json() as ReportDraft;
    expect((await savePlan(monthly, "no")).json().error).toBe("WEEKLY_CONTENT_INVALID");
    expect("weeklyContent" in ((await app.inject({ method: "GET", url: `/api/v1/report-drafts/${monthly.id}` })).json())).toBe(false);
  });

  it("does not require any unused Monthly section, and refuses Monthly-only captures on a weekly report", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    expect(created.sections).toEqual({ executive_summary: "required", previous_period_overview: "required", top_campaigns: "required", top_flows: "required", next_week_plan: "optional" });
    expect(created.validation.errors.map(({ screenshotType }) => screenshotType).sort()).toEqual(["overview", "previous_period_overview", "top_campaigns", "top_flows"]);
    const complete = await captureWeek(created);
    // Nothing is missing: the four captures await only machine validation (done by auto-generate), no Monthly section is required.
    expect(complete.validation.errors.map(({ code, screenshotType }) => `${code}:${screenshotType}`).sort()).toEqual(["overview", "previous_period_overview", "top_campaigns", "top_flows"].map((type) => `REQUIRED_SCREENSHOT_UNAPPROVED:${type}`));
    for (const type of ["deliverability", "month_comparison", "campaign_performance", "email_subscriber_growth"] as const) {
      expect((await saveAutomatic(complete, type)).json().error).toBe("AUTOMATIC_SECTION_NOT_ENABLED");
    }
  });

  it("blocks generation when Klaviyo's printed share disagrees with the verified dollars, or is missing", async () => {
    await start();
    for (const evidence of [{ ...WEEKLY_SUMMARY_EVIDENCE, campaignRevenueShare: "40.00%", flowRevenueShare: "60.00%" }, { ...WEEKLY_SUMMARY_EVIDENCE, campaignRevenueShare: null, flowRevenueShare: null }]) {
      const created = (await createWeekly(evidence.campaignRevenueShare ? "2026-12-07" : "2026-11-30")).json() as ReportDraft;
      let report = created;
      for (const type of WEEK_CAPTURES) report = (await saveAutomatic(report, type, {}, report.period, weeklyProof(type, report.period, evidence))).json().report as ReportDraft;
      const response = await autoGenerate(report);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("REPORT_WEEKLY_SUMMARY_UNVERIFIED");
    }
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it("persists Previous Week as machine-validated evidence proven against the previous seven days", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const response = await saveAutomatic(created, "previous_period_overview");
    expect(response.statusCode, response.body).toBe(200);
    const record = (response.json().report as ReportDraft).screenshots.find(({ type }) => type === "previous_period_overview")!;
    expect(record).toMatchObject({ type: "previous_period_overview", clientId: created.client.id, reportPeriod: { startDate: "2026-12-07", endDate: "2026-12-13" }, periodConfirmed: true, captureOrigin: "live_acceptance_import",
      sourceProof: { sourceIdentity: "klaviyo-home|business-performance-summary|previous-period", expectedPeriod: { startDate: "2026-11-30", endDate: "2026-12-06" }, observedPeriod: { startDate: "2026-11-30", endDate: "2026-12-06" } } });
    // Persisted: the reloaded report holds it, and it counts towards the weekly contract.
    const reloaded = (await app.inject({ method: "GET", url: `/api/v1/report-drafts/${created.id}` })).json() as ReportDraft;
    expect(reloaded.screenshots.map(({ type }) => type)).toEqual(["previous_period_overview"]);
    // Saved, awaiting only machine validation at generation: no longer missing.
    expect(reloaded.validation.errors.filter(({ screenshotType }) => screenshotType === "previous_period_overview").map(({ code }) => code)).toEqual(["REQUIRED_SCREENSHOT_UNAPPROVED"]);
  });

  it("refuses Previous Week from another client or for another report type", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    expect((await saveAutomatic(created, "previous_period_overview", { "x-expected-client-id": "another-client" })).json().error).toBe("REPORT_CLIENT_MISMATCH");
    expect((await saveAutomatic(created, "previous_period_overview", { "x-expected-report-type": "monthly" })).json().error).toBe("REPORT_TYPE_MISMATCH");
    expect(((await app.inject({ method: "GET", url: `/api/v1/report-drafts/${created.id}` })).json() as ReportDraft).screenshots).toEqual([]);
  });

  it("the final weekly report requires all four weekly captures (machine-validated), never three", async () => {
    await start();
    for (const missing of WEEK_CAPTURES) {
      const created = (await createWeekly(missing === "overview" ? "2026-11-30" : missing === "previous_period_overview" ? "2026-12-07" : missing === "top_campaigns" ? "2026-11-23" : "2026-11-16")).json() as ReportDraft;
      let report = created;
      for (const type of WEEK_CAPTURES.filter((type) => type !== missing)) report = (await saveAutomatic(report, type)).json().report as ReportDraft;
      const response = await autoGenerate(report);
      expect(response.statusCode, missing).toBe(400);
      expect(response.json(), missing).toMatchObject({ error: "REQUIRED_SCREENSHOT_MISSING", message: `Automatic capture ${missing} is missing; nothing was generated.` });
    }
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it("refuses a Previous Week overview that shows the current week, and a weekly-only capture on a monthly report", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const wrongWeek = await saveAutomatic(created, "previous_period_overview", {}, created.period, { ...weeklyProof("previous_period_overview", created.period), expectedPeriod: { startDate: "2026-12-07", endDate: "2026-12-13" }, observedPeriod: { startDate: "2026-12-07", endDate: "2026-12-13" } });
    expect(wrongWeek.json().error).toBe("REPORT_PERIOD_NOT_CONFIRMED");
    const monthly = (await createMonthly(11)).json() as ReportDraft;
    const onMonthly = await saveAutomatic(monthly, "previous_period_overview", { "x-expected-report-type": "monthly", "x-expected-report-month": "2026-11" });
    expect(onMonthly.json().error).toBe("AUTOMATIC_SECTION_NOT_ENABLED");
  });

  it("serves, downloads and redownloads the same saved PDF under a weekly file name, and does not render twice", async () => {
    await start();
    const { created, response } = await generatedWeek();
    const first = await app.inject({ method: "GET", url: `/api/v1/report-drafts/${created.id}/pdf?download=1` });
    expect(first.headers["content-disposition"]).toBe('attachment; filename="Club-Furniture-Weekly-Report-2026-12-07-to-2026-12-13.pdf"');
    const again = await app.inject({ method: "GET", url: `/api/v1/report-drafts/${created.id}/pdf` });
    expect(again.rawPayload.equals(first.rawPayload)).toBe(true);
    const repeat = await autoGenerate(response.json().report);
    expect(repeat.json().artifact.id).toBe(response.json().artifact.id);
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the panel shows another week, or sends a month for a weekly report", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const saved = await captureWeek(created);
    const otherWeek = await autoGenerate(saved, { expectedPeriod: { startDate: "2026-11-30", endDate: "2026-12-06" } });
    expect(otherWeek.statusCode).toBe(409);
    expect(otherWeek.json().error).toBe("REPORT_PERIOD_MISMATCH");
    const month = await autoGenerate(saved, { expectedReportMonth: { year: 2026, month: 12 } });
    expect(month.json().error).toBe("REPORT_PERIOD_MISMATCH");
    expect(renderer.render).not.toHaveBeenCalled();
  });
});

describe("weekly Google Drive hierarchy", () => {
  const pathOf = (id: string): string[] => { const names: string[] = []; for (let file = drive.files.get(id); file && file.id !== ROOT; file = drive.files.get(file.parents[0]!)) names.unshift(file.name); return names; };

  it("stores the PDF and Doc in Weekly / year / date range / client, with weekly names", async () => {
    await start({ withDrive: true });
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const response = await autoGenerate(await captureWeek(created));
    const artifact = response.json().artifact;
    expect(artifact.driveDelivery).toMatchObject({ driveUploadStatus: "uploaded", driveFileName: "Club Furniture - Weekly Report - Dec 7-13 2026.pdf", driveUploadAction: "created" });
    expect(artifact.googleDoc).toMatchObject({ googleDocStatus: "synced", googleDocName: "Club Furniture - Weekly Report - Dec 7-13 2026", googleDocAction: "created" });
    expect(pathOf(artifact.driveDelivery.driveFileId)).toEqual(["Weekly", "2026", "2026-12-07 to 2026-12-13", "Club Furniture", "Club Furniture - Weekly Report - Dec 7-13 2026.pdf"]);
    expect(pathOf(artifact.googleDoc.googleDocId)).toEqual(["Weekly", "2026", "2026-12-07 to 2026-12-13", "Club Furniture", "Club Furniture - Weekly Report - Dec 7-13 2026"]);
    const doc = drive.files.get(artifact.googleDoc.googleDocId)!;
    expect(doc.mimeType).toBe(GOOGLE_DOC);
    expect(doc.html).toContain("<h1>Weekly Performance Report, December 7–13, 2026</h1><p><b>Brand: Club Furniture</b></p>");
    expect(doc.html).toContain("<p><b>Total Attributed Revenue:</b> $173,849.26</p>");
    expect(doc.html).toContain("<p><b>Previous Week</b> · November 30 – December 6, 2026</p>");
    expect(doc.html).toMatch(/<b>Top Campaigns<\/b>.*<b>Top Flows<\/b>.*<b>Next week&#39;s Plan:<\/b>/s);
    expect(doc.appProperties).toMatchObject({ tentionClientId: "club-furniture", tentionReportType: "weekly", tentionReportPeriod: "2026-12-07..2026-12-13" });
    expect(doc.appProperties?.tentionReportMonth).toBeUndefined();
    expect(drive.files.get(artifact.driveDelivery.driveFileId)!.appProperties).toMatchObject({ tentionReportType: "weekly", tentionReportPeriod: "2026-12-07..2026-12-13" });
  });

  it("regenerating the same week updates the same PDF and Doc (no copies), and monthly stays under ROOT / year / Month", async () => {
    await start({ withDrive: true });
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const first = (await autoGenerate(await captureWeek(created))).json();
    // A retake produces new captures and a new PDF for the same week.
    const retaken = (await app.inject({ method: "PUT", url: `/api/v1/report-drafts/${created.id}/screenshots/overview/automatic-image`, payload: Buffer.concat([PNG]), headers: {
      "content-type": "image/png", "x-expected-version": String(first.report.version), "x-period-confirmed": "true", "x-source-url": "https://www.klaviyo.com/dashboard",
      "x-capture-proof": JSON.stringify(createScreenshotSourceProof("overview", created.period, undefined, null, null, { ...WEEKLY_SUMMARY_EVIDENCE, totalRevenue: "$584,032.36" })),
      "x-expected-client-id": "club-furniture", "x-expected-report-month": "2026-12", "x-expected-report-type": "weekly", "x-expected-period-start": "2026-12-07", "x-expected-period-end": "2026-12-13",
    } })).json().report as ReportDraft;
    const second = (await autoGenerate(retaken)).json();
    expect(second.artifact.id).not.toBe(first.artifact.id);
    expect(second.artifact.driveDelivery).toMatchObject({ driveUploadAction: "updated", driveFileId: first.artifact.driveDelivery.driveFileId });
    expect(second.artifact.googleDoc).toMatchObject({ googleDocAction: "updated", googleDocId: first.artifact.googleDoc.googleDocId });
    expect(drive.named("Club Furniture - Weekly Report - Dec 7-13 2026.pdf")).toHaveLength(1);
    expect(drive.named("Club Furniture - Weekly Report - Dec 7-13 2026")).toHaveLength(1);
    expect([...drive.files.values()].some(({ name }) => / \(\d\)/.test(name))).toBe(false);

    // A monthly report for the same client still goes to ROOT / 2026 / November, beside (never inside) Weekly.
    const monthly = (await createMonthly(11)).json() as ReportDraft;
    const monthlyUpload = (await app.inject({ method: "PUT", url: `/api/v1/report-drafts/${monthly.id}/screenshots/overview/image`, payload: Buffer.concat([PNG, Buffer.from("m")]), headers: {
      "content-type": "image/png", "x-expected-version": "1", "x-period-confirmed": "true", "x-source-url": "https://www.klaviyo.com/dashboard",
      "x-capture-proof": JSON.stringify(createScreenshotSourceProof("overview", monthly.period, undefined, null, null, SUMMARY_EVIDENCE)),
    } })).json().report as ReportDraft;
    expect(monthlyUpload.screenshots[0]!.reportPeriod).toBeUndefined();
    const reviewed = (await app.inject({ method: "POST", url: `/api/v1/report-drafts/${monthly.id}/events`, payload: { expectedVersion: monthlyUpload.version, event: "SUBMIT_FOR_REVIEW" } })).json();
    const monthlyResult = (await app.inject({ method: "POST", url: `/api/v1/report-drafts/${monthly.id}/generate`, payload: { expectedVersion: reviewed.version, expectedReportMonth: { year: 2026, month: 11 } } })).json();
    expect(monthlyResult.artifact.templateVersion).toBe("tention-monthly-v1");
    expect(pathOf(monthlyResult.artifact.driveDelivery.driveFileId)).toEqual(["2026", "November", "Club Furniture - November 2026.pdf"]);
    expect(drive.files.get(monthlyResult.artifact.googleDoc.googleDocId)!.appProperties).toEqual({ tentionManaged: "true", tentionClientId: "club-furniture", tentionReportMonth: "2026-11", tentionWrittenAt: expect.any(String) });
    const rootFolders = [...drive.files.values()].filter(({ parents, mimeType }) => parents.includes(ROOT) && mimeType === FOLDER).map(({ name }) => name).sort();
    expect(rootFolders).toEqual(["2026", "Weekly"]);
  });

  it("never overwrites a same-named PDF in the week folder that Tention did not create", async () => {
    await start({ withDrive: true });
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const first = (await autoGenerate(await captureWeek(created))).json();
    const fileId = first.artifact.driveDelivery.driveFileId as string;
    // Someone replaced Tention's PDF with their own file of the same name.
    drive.files.get(fileId)!.appProperties = {};
    const retry = await app.inject({ method: "POST", url: `/api/v1/report-drafts/${created.id}/pdf-artifact/drive-delivery`, payload: {} });
    expect(retry.json().driveDelivery).toMatchObject({ driveUploadStatus: "failed", driveErrorCode: "DRIVE_FILE_NOT_TENTION_MANAGED" });
    expect(drive.named("Club Furniture - Weekly Report - Dec 7-13 2026.pdf")).toHaveLength(1);
  });
});

describe("weekly reports created before weekly-v2", () => {
  it("an unfinished weekly-v1 draft (never generated) is completed and generated with weekly-v2, and records it", async () => {
    await start();
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    // Re-store it as an old weekly-v1 draft: v1 sections, no weekly content.
    await repository.delete(created.id, created.version);
    const { weeklyContent: _none, ...legacy } = created;
    const old = await repository.create({ ...legacy, sections: { executive_summary: "required", top_campaigns: "required", top_flows: "required", month_comparison: "required", deliverability: "required", campaign_metrics: "required", analysis: "optional" } });
    expect(old.weeklyContent).toBeUndefined();
    const response = await autoGenerate(await captureWeek(old));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().artifact.templateVersion).toBe("tention-weekly-v2");
    expect(response.json().report.weeklyContent).toEqual({ templateVersion: "tention-weekly-v2", nextWeekPlan: null });
    // The artifact is found again under the template it was rendered with.
    expect((await app.inject({ method: "GET", url: `/api/v1/report-drafts/${old.id}/pdf-artifact` })).json().id).toBe(response.json().artifact.id);
  });
});
