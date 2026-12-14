import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository } from "@tention/report-domain";
import { clientReportTargetsInputSchema, createScreenshotSourceProof, type ReportDraft, type ScreenshotType } from "@tention/report-schema";
import { buildApp } from "./app.js";
import { InMemoryPdfArtifactStorage } from "./storage/pdf-artifact-storage.js";
import { InMemoryScreenshotStorage } from "./storage/screenshot-storage.js";
import { GoogleDrivePdfDelivery } from "./delivery/google-drive-delivery.js";
import { SUMMARY_EVIDENCE } from "./test-support/business-performance.js";
import { FakeDrive, FOLDER, GOOGLE_DOC, ROOT } from "./test-support/fake-drive.js";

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

async function start(options: { withDrive?: boolean } = {}) {
  const targets = new InMemoryClientReportTargetsRepository();
  await targets.save("club-furniture", clientReportTargetsInputSchema.parse({ profile: { name: "Club Furniture", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "KyqTnx" }, sections: null } }), NOW);
  await targets.save("club-furniture-outlet", clientReportTargetsInputSchema.parse({ profile: { name: "Club Furniture Outlet", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "Other1" }, sections: null } }), NOW);
  drive = new FakeDrive();
  const delivery = options.withDrive ? new GoogleDrivePdfDelivery({ clientId: "c", clientSecret: "s", refreshToken: "r", rootFolderId: ROOT }, drive.fetch as unknown as typeof fetch, drive.now) : null;
  renderer = { render: vi.fn().mockResolvedValue(renderedPdf), close: async () => undefined };
  app = buildApp({ requireClientSetupReady: false, now: () => new Date(NOW), repository: new InMemoryReportDraftRepository(), clientReportTargetsRepository: targets, screenshotStorage: new InMemoryScreenshotStorage(), pdfArtifactStorage: new InMemoryPdfArtifactStorage(), pdfRenderer: renderer, pdfDriveDelivery: delivery, googleDocSync: delivery });
}
afterEach(async () => app?.close());

const createWeekly = (periodStart: string, extra: Record<string, unknown> = {}, client = CLIENT) => app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client, reportType: "weekly", periodStart, sections: { executive_summary: "required" }, ...extra } });
const createMonthly = (month: number) => app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: CLIENT, reportMonth: { year: 2026, month }, sections: { executive_summary: "required" } } });
function saveAutomatic(report: ReportDraft, type: ScreenshotType = "overview", headers: Record<string, string> = {}, proofPeriod = report.period) {
  return app.inject({ method: "PUT", url: `/api/v1/report-drafts/${report.id}/screenshots/${type}/automatic-image`, payload: PNG, headers: {
    "content-type": "image/png", "x-expected-version": String(report.version), "x-period-confirmed": "true", "x-source-url": "https://www.klaviyo.com/dashboard",
    "x-capture-proof": JSON.stringify(createScreenshotSourceProof(type, proofPeriod, undefined, null, null, SUMMARY_EVIDENCE)),
    "x-expected-client-id": report.client.id, "x-expected-report-month": `${report.reportMonth.year}-${String(report.reportMonth.month).padStart(2, "0")}`,
    "x-expected-report-type": "weekly", "x-expected-period-start": report.period.startDate, "x-expected-period-end": report.period.endDate, ...headers,
  } });
}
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
  async function generatedWeek() {
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const saved = (await saveAutomatic(created)).json().report as ReportDraft;
    const response = await autoGenerate(saved);
    return { created, response };
  }

  it("generates with the weekly template, weekly cover and exact dates; nothing monthly", async () => {
    await start();
    const { response } = await generatedWeek();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ report: { status: "generated", reportType: "weekly" }, artifact: { templateVersion: "tention-weekly-v1" } });
    const html = renderer.render.mock.calls[0]![0] as string;
    expect(html).toContain("WEEKLY PERFORMANCE REPORT");
    expect(html).toContain("Club Furniture");
    expect(html).toContain("<span>Period</span><strong>Dec 7 – Dec 13, 2026</strong>");
    expect(html).toContain("<span>Previous Period</span><strong>Nov 30 – Dec 6, 2026</strong>");
    expect(html).toContain('data-report-layout="tention-weekly-v1"');
    expect(html).toContain("$584,032.35");
    expect(html).not.toMatch(/Monthly|December 2026|Reporting Period: December/);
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
    const saved = (await saveAutomatic(created)).json().report as ReportDraft;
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
    const { response } = await (async () => { const created = (await createWeekly("2026-12-07")).json() as ReportDraft; const saved = (await saveAutomatic(created)).json().report as ReportDraft; return { response: await autoGenerate(saved) }; })();
    const artifact = response.json().artifact;
    expect(artifact.driveDelivery).toMatchObject({ driveUploadStatus: "uploaded", driveFileName: "Club Furniture - Weekly Report - Dec 7-13 2026.pdf", driveUploadAction: "created" });
    expect(artifact.googleDoc).toMatchObject({ googleDocStatus: "synced", googleDocName: "Club Furniture - Weekly Report - Dec 7-13 2026", googleDocAction: "created" });
    expect(pathOf(artifact.driveDelivery.driveFileId)).toEqual(["Weekly", "2026", "2026-12-07 to 2026-12-13", "Club Furniture", "Club Furniture - Weekly Report - Dec 7-13 2026.pdf"]);
    expect(pathOf(artifact.googleDoc.googleDocId)).toEqual(["Weekly", "2026", "2026-12-07 to 2026-12-13", "Club Furniture", "Club Furniture - Weekly Report - Dec 7-13 2026"]);
    const doc = drive.files.get(artifact.googleDoc.googleDocId)!;
    expect(doc.mimeType).toBe(GOOGLE_DOC);
    expect(doc.html).toContain("WEEKLY PERFORMANCE REPORT");
    expect(doc.html).toContain("Period: <b>Dec 7 – Dec 13, 2026</b>");
    expect(doc.appProperties).toMatchObject({ tentionClientId: "club-furniture", tentionReportType: "weekly", tentionReportPeriod: "2026-12-07..2026-12-13" });
    expect(doc.appProperties?.tentionReportMonth).toBeUndefined();
    expect(drive.files.get(artifact.driveDelivery.driveFileId)!.appProperties).toMatchObject({ tentionReportType: "weekly", tentionReportPeriod: "2026-12-07..2026-12-13" });
  });

  it("regenerating the same week updates the same PDF and Doc (no copies), and monthly stays under ROOT / year / Month", async () => {
    await start({ withDrive: true });
    const created = (await createWeekly("2026-12-07")).json() as ReportDraft;
    const first = (await autoGenerate((await saveAutomatic(created)).json().report)).json();
    // A retake produces new captures and a new PDF for the same week.
    const retaken = (await app.inject({ method: "PUT", url: `/api/v1/report-drafts/${created.id}/screenshots/overview/automatic-image`, payload: Buffer.concat([PNG]), headers: {
      "content-type": "image/png", "x-expected-version": String(first.report.version), "x-period-confirmed": "true", "x-source-url": "https://www.klaviyo.com/dashboard",
      "x-capture-proof": JSON.stringify(createScreenshotSourceProof("overview", created.period, undefined, null, null, { ...SUMMARY_EVIDENCE, totalRevenue: "$584,032.36" })),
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
    const first = (await autoGenerate((await saveAutomatic(created)).json().report)).json();
    const fileId = first.artifact.driveDelivery.driveFileId as string;
    // Someone replaced Tention's PDF with their own file of the same name.
    drive.files.get(fileId)!.appProperties = {};
    const retry = await app.inject({ method: "POST", url: `/api/v1/report-drafts/${created.id}/pdf-artifact/drive-delivery`, payload: {} });
    expect(retry.json().driveDelivery).toMatchObject({ driveUploadStatus: "failed", driveErrorCode: "DRIVE_FILE_NOT_TENTION_MANAGED" });
    expect(drive.named("Club Furniture - Weekly Report - Dec 7-13 2026.pdf")).toHaveLength(1);
  });
});
