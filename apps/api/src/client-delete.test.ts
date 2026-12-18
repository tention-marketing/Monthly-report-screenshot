import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  InMemoryClientDeletionRepository, InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository, ReportPersistenceError, upsertScreenshotMetadata,
  type ClientDeletionRepository,
} from "@tention/report-domain";
import { createScreenshotSourceProof as baseProof, isHomeCaptureType, type ReportDraft, type ScreenshotRecord } from "@tention/report-schema";
import { buildApp } from "./app.js";
import { InMemoryScreenshotStorage } from "./storage/screenshot-storage.js";
import { InMemoryPdfArtifactStorage } from "./storage/pdf-artifact-storage.js";
import { SUMMARY_EVIDENCE } from "./test-support/business-performance.js";

// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' clients use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

/** Delete Client: the client and every record that belongs only to it, atomically, by stable client ID. Drive files stay. */
const NOW = new Date("2026-11-06T12:00:00Z");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9J5c0AAAAASUVORK5CYII=", "base64");
const renderedPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const BLING = "bling-d-up";
const OTHER = "steven-dann";
let app: FastifyInstance;
let repository: InMemoryReportDraftRepository;
let targets: InMemoryClientReportTargetsRepository;
let screenshotStorage: InMemoryScreenshotStorage;
let pdfStorage: InMemoryPdfArtifactStorage;
let drive: { deliver: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn>; trash: ReturnType<typeof vi.fn> };
let docs: { syncGoogleDoc: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };

function build(clientDeletionRepository?: ClientDeletionRepository | null) {
  return buildApp({
    now: () => new Date(NOW), repository, clientReportTargetsRepository: targets, screenshotStorage, pdfArtifactStorage: pdfStorage,
    pdfRenderer: { render: vi.fn().mockResolvedValue(renderedPdf), close: async () => undefined }, pdfDriveDelivery: drive, googleDocSync: docs,
    ...(clientDeletionRepository !== undefined ? { clientDeletionRepository } : {}),
  });
}
beforeEach(() => {
  repository = new InMemoryReportDraftRepository(); targets = new InMemoryClientReportTargetsRepository(); screenshotStorage = new InMemoryScreenshotStorage(); pdfStorage = new InMemoryPdfArtifactStorage();
  drive = { deliver: vi.fn().mockResolvedValue({ fileId: "drive-file", folderId: "october-folder", webViewLink: "https://drive.google.com/file/d/drive-file/view", action: "created" }), delete: vi.fn(), trash: vi.fn() };
  docs = { syncGoogleDoc: vi.fn().mockResolvedValue({ docId: "doc-1", folderId: "october-folder", webViewLink: "https://docs.google.com/document/d/doc-1/edit", version: "1", action: "created" }), delete: vi.fn() };
  app = build();
});
afterEach(async () => app.close());

const setupResponse = (clientId: string) => app.inject({ method: "GET", url: `/api/v1/clients/${clientId}/setup` });
const targetsOf = async (clientId: string) => (await app.inject({ method: "GET", url: `/api/v1/clients/${clientId}/report-targets` })).json();
const clientIds = async () => ((await app.inject({ method: "GET", url: "/api/v1/client-setups" })).json() as Array<{ clientId: string }>).map(({ clientId }) => clientId).sort();
const allReports = async () => (await app.inject({ method: "GET", url: "/api/v1/report-drafts" })).json() as ReportDraft[];
const deleteClient = (clientId: string) => app.inject({ method: "DELETE", url: `/api/v1/clients/${encodeURIComponent(clientId)}` });

async function readyClient(name: string, clientId: string, metricId: string, dashboard: string) {
  expect((await app.inject({ method: "POST", url: "/api/v1/clients", payload: { name } })).json()).toMatchObject({ clientId });
  await completeSetup(clientId, name, metricId, dashboard);
}
async function completeSetup(clientId: string, name: string, metricId: string, dashboard: string) {
  const { clientId: _id, createdAt: _c, updatedAt: _u, ...current } = await targetsOf(clientId);
  const saved = await app.inject({ method: "PUT", url: `/api/v1/clients/${clientId}/report-targets`, payload: {
    ...current,
    profile: { ...current.profile, timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: metricId } },
    businessReview: { dashboardUrl: `https://www.klaviyo.com/analytics/dashboards/${dashboard}`, displayName: "Business Review", accountLabel: name },
    sourceUrls: { deliverabilityUrl: "https://www.klaviyo.com/analytics/deliverability/email/score", subscriberGrowthUrl: "https://www.klaviyo.com/people/subscribers" },
  } });
  expect(saved.statusCode).toBe(200);
  expect((await setupResponse(clientId)).json()).toMatchObject({ status: "READY" });
}
const bothClients = async () => { await readyClient("Bling'd Up", BLING, "BLmet1", "01BLBR"); await readyClient("Steven Dann", OTHER, "SDmet1", "01SDBR"); };
const createReport = async (month: number, clientId: string): Promise<ReportDraft> => {
  const response = await app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: clientId }, reportMonth: { year: 2026, month }, sections: { executive_summary: "required" } } });
  expect(response.statusCode).toBe(201);
  return response.json();
};
async function withCapture(report: ReportDraft): Promise<ReportDraft> {
  const storageKey = `reports/${report.id}/overview/shot.png`;
  const asset = await screenshotStorage.put(storageKey, PNG);
  const monthLabel = report.reportMonth.month === 10 ? "Oct 1, 2026 - Oct 31, 2026" : "Sep 1, 2026 - Sep 30, 2026";
  const screenshot: ScreenshotRecord = {
    id: "11111111-1111-4111-8111-111111111111", clientId: report.client.id, reportMonth: report.reportMonth, type: "overview",
    capturedAt: NOW.toISOString(), sourceUrl: "https://www.klaviyo.com/dashboard", width: 1, height: 1, approved: false,
    storageKey, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256, captureOrigin: "live_acceptance_import",
    approvedAt: null, periodConfirmed: true, sourceProof: createScreenshotSourceProof("overview", report.period, undefined, null, null, { ...SUMMARY_EVIDENCE, visiblePeriodText: monthLabel }),
  };
  return repository.save(upsertScreenshotMetadata(report, screenshot, "overview", { now: NOW }), report.version);
}
async function generated(month: number, clientId: string): Promise<ReportDraft> {
  const draft = await withCapture(await createReport(month, clientId));
  const response = await app.inject({ method: "POST", url: `/api/v1/report-drafts/${draft.id}/auto-generate`, payload: { expectedVersion: draft.version, expectedReportMonth: draft.reportMonth } });
  expect(response.json()).toMatchObject({ report: { status: "generated" }, artifact: { driveDelivery: { driveUploadStatus: "uploaded" }, googleDoc: { googleDocStatus: "synced" } } });
  return response.json().report;
}

describe("DELETE /api/v1/clients/:clientId", () => {
  it("4 + 14. deletes a client with zero reports: its setup (account, timezone, currency, metric, sources) is gone", async () => {
    await bothClients();
    const response = await deleteClient(BLING);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deleted: true, clientId: BLING, reportIds: [], reportsDeleted: 0, driveFilesDeleted: false, driveFilesRetained: 0 });
    expect((await setupResponse(BLING)).statusCode).toBe(404);
    const after = await targets.get(BLING);
    expect(after).toMatchObject({ profile: null, businessReview: null });
    expect(await clientIds()).toEqual([OTHER]);
  });

  it("5 + 15. deletes every report of the client: rows, lifecycle history, screenshots, PDF artifacts with Drive/Doc metadata", async () => {
    await bothClients();
    const october = await generated(10, BLING);
    const september = await withCapture(await createReport(9, BLING));
    const august = await createReport(8, BLING);
    const [artifact] = await repository.listArtifacts(october.id);
    expect(artifact).toMatchObject({ driveDelivery: { driveFileId: "drive-file" }, googleDoc: { googleDocId: "doc-1" } });
    const response = await deleteClient(BLING);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ deleted: true, clientId: BLING, reportsDeleted: 3, driveFilesDeleted: false, driveFilesRetained: 2 });
    expect([...response.json().reportIds].sort()).toEqual([october.id, september.id, august.id].sort());
    for (const report of [october, september, august]) {
      expect(await repository.getById(report.id)).toBeNull();
      await expect(repository.getHistory(report.id)).rejects.toMatchObject({ code: "REPORT_NOT_FOUND" });
      expect(await repository.listArtifacts(report.id)).toEqual([]);
      expect((await app.inject({ method: "GET", url: `/api/v1/report-drafts/${report.id}` })).statusCode).toBe(404);
    }
    // Local files recorded on those reports went through the same cleanup as Delete Report.
    expect(await screenshotStorage.get(october.screenshots[0]!.storageKey!)).toBeNull();
    expect(await screenshotStorage.get(september.screenshots[0]!.storageKey!)).toBeNull();
    expect(await pdfStorage.get(artifact!.storageKey)).toBeNull();
    expect(await allReports()).toEqual([]);
  });

  it("6 + 18. another client's setup, reports, screenshots and PDFs stay byte-for-byte unchanged — even with the same display name", async () => {
    await bothClients();
    // A third client whose display name is identical to Bling'd Up's, under a different stable ID.
    const { clientId: _id, createdAt: _c, updatedAt: _u, ...otherInput } = await targetsOf(OTHER);
    await targets.save("bling-d-up-2", { ...otherInput, profile: { name: "Bling'd Up", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "BL2met" }, sections: null }, businessReview: null } as never, NOW);
    const theirs = await generated(10, OTHER);
    const theirArtifacts = await repository.listArtifacts(theirs.id);
    const theirHistory = await repository.getHistory(theirs.id);
    const otherTargets = await targetsOf(OTHER); const twinTargets = await targetsOf("bling-d-up-2");
    await createReport(10, BLING);
    expect((await deleteClient(BLING)).statusCode).toBe(200);
    expect(await repository.getById(theirs.id)).toEqual(theirs);
    expect(await repository.listArtifacts(theirs.id)).toEqual(theirArtifacts);
    expect(await repository.getHistory(theirs.id)).toEqual(theirHistory);
    expect(await screenshotStorage.get(theirs.screenshots[0]!.storageKey!)).not.toBeNull();
    expect(await pdfStorage.get(theirArtifacts[0]!.storageKey)).not.toBeNull();
    expect(await targetsOf(OTHER)).toEqual(otherTargets);
    expect(await targetsOf("bling-d-up-2")).toEqual(twinTargets);
    expect(await clientIds()).toEqual(["bling-d-up-2", OTHER]);
    expect((await allReports()).map(({ id }) => id)).toEqual([theirs.id]);
  });

  it("7. never deletes Google Drive files or Google Docs", async () => {
    await bothClients();
    await generated(10, BLING);
    expect((await deleteClient(BLING)).json()).toMatchObject({ driveFilesDeleted: false, driveFilesRetained: 2 });
    expect(drive.delete).not.toHaveBeenCalled(); expect(drive.trash).not.toHaveBeenCalled(); expect(docs.delete).not.toHaveBeenCalled();
    expect(drive.deliver).toHaveBeenCalledTimes(1); expect(docs.syncGoogleDoc).toHaveBeenCalledTimes(1);
  });

  it("12. returns 404 for a client that does not exist and deletes nothing", async () => {
    await bothClients();
    const report = await createReport(10, BLING);
    const response = await deleteClient("no-such-client");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "CLIENT_NOT_FOUND", message: "This client no longer exists." });
    expect(await clientIds()).toEqual([BLING, OTHER]);
    expect(await repository.getById(report.id)).toEqual(report);
  });

  it("12. a second delete of the same client is a safe 404", async () => {
    await bothClients();
    expect((await deleteClient(BLING)).statusCode).toBe(200);
    expect((await deleteClient(BLING)).statusCode).toBe(404);
  });

  it("13. a storage failure returns 500 and deletes nothing", async () => {
    await bothClients();
    const report = await withCapture(await createReport(10, BLING));
    await app.close();
    app = build({ deleteClient: vi.fn().mockRejectedValue(new ReportPersistenceError("DATABASE_UNAVAILABLE", "PostgreSQL persistence operation failed.")) });
    const response = await deleteClient(BLING);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "CLIENT_DELETE_FAILED", message: "Client could not be deleted. Nothing was deleted." });
    expect(await clientIds()).toEqual([BLING, OTHER]);
    expect(await repository.getById(report.id)).toEqual(report);
    expect(await screenshotStorage.get(report.screenshots[0]!.storageKey!)).not.toBeNull();
  });

  it("13. a client with a generating report is refused with 409 and nothing is deleted (not even its other months)", async () => {
    await bothClients();
    const september = await createReport(9, BLING);
    const october = await createReport(10, BLING);
    const generating = await repository.save({ ...october, status: "generating", version: october.version + 1 }, october.version);
    const response = await deleteClient(BLING);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "CLIENT_DELETE_BLOCKED_GENERATING" });
    expect(await repository.getById(september.id)).toEqual(september);
    expect(await repository.getById(generating.id)).toEqual(generating);
    expect((await setupResponse(BLING)).json()).toMatchObject({ status: "READY" });
  });

  it("19. the deleted client stays deleted on every later read (no stale restore)", async () => {
    await bothClients();
    await createReport(10, BLING);
    expect((await deleteClient(BLING)).statusCode).toBe(200);
    expect(await clientIds()).toEqual([OTHER]);
    expect(((await app.inject({ method: "GET", url: "/api/v1/clients" })).json() as Array<{ clientId: string }>).map(({ clientId }) => clientId)).toEqual([OTHER]);
    expect((await app.inject({ method: "GET", url: `/api/v1/report-drafts?clientId=${BLING}` })).json()).toEqual([]);
  });

  it("20. automatic capture for the deleted client cannot resume: saves to its reports and new reports are refused", async () => {
    await bothClients();
    const report = await createReport(10, BLING);
    expect((await deleteClient(BLING)).statusCode).toBe(200);
    const save = await app.inject({ method: "PUT", url: `/api/v1/report-drafts/${report.id}/screenshots/overview/automatic-image`, headers: {
      "content-type": "image/png", "x-expected-version": String(report.version), "x-period-confirmed": "true", "x-expected-client-id": BLING, "x-expected-report-month": "2026-10",
      "x-capture-proof": JSON.stringify(createScreenshotSourceProof("overview", report.period, undefined, null, null, { ...SUMMARY_EVIDENCE, visiblePeriodText: "Oct 1, 2026 - Oct 31, 2026" })),
    }, payload: PNG });
    expect(save.statusCode).toBe(404);
    expect(await repository.getById(report.id)).toBeNull();
    const recreate = await app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: BLING }, reportMonth: { year: 2026, month: 10 }, sections: { executive_summary: "required" } } });
    expect(recreate.statusCode).toBeGreaterThanOrEqual(400);
    expect(await allReports()).toEqual([]);
  });

  it("the client can be added again under the same name and starts empty", async () => {
    await bothClients();
    await createReport(10, BLING);
    expect((await deleteClient(BLING)).statusCode).toBe(200);
    // Its verified Klaviyo account and metric ID are released, so the new setup can verify them again.
    await readyClient("Bling'd Up", BLING, "BLmet1", "01BLBR");
    expect((await app.inject({ method: "GET", url: `/api/v1/report-drafts?clientId=${BLING}` })).json()).toEqual([]);
  });

  it("16 + 17. Delete Report still deletes one month only and never the client", async () => {
    await bothClients();
    const october = await createReport(10, BLING);
    const september = await createReport(9, BLING);
    const response = await app.inject({ method: "DELETE", url: `/api/v1/clients/${BLING}/reports/${october.id}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deleted: true, reportId: october.id, clientId: BLING, reportMonth: { year: 2026, month: 10 }, driveFilesDeleted: false, driveFilesRetained: 0 });
    expect(await repository.getById(september.id)).toEqual(september);
    expect((await setupResponse(BLING)).json()).toMatchObject({ clientId: BLING, status: "READY" });
    expect(await clientIds()).toEqual([BLING, OTHER]);
  });

  it("is unavailable (500, nothing deleted) when the storage mode has no atomic client deletion", async () => {
    await bothClients();
    await app.close();
    app = build(null);
    expect((await deleteClient(BLING)).json()).toMatchObject({ error: "CLIENT_DELETE_UNAVAILABLE" });
    expect(await clientIds()).toEqual([BLING, OTHER]);
  });
});

describe("InMemoryClientDeletionRepository", () => {
  it("plans both stores before committing either: a refused deletion leaves the setup and every report", async () => {
    await targets.save(BLING, { profile: { name: "Bling'd Up", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: null }, sections: null } } as never, NOW);
    const deletion = new InMemoryClientDeletionRepository(repository, targets);
    await expect(deletion.deleteClient("missing")).rejects.toMatchObject({ code: "CLIENT_NOT_FOUND" });
    expect((await targets.get(BLING)).profile).not.toBeNull();
    await expect(deletion.deleteClient(BLING)).resolves.toMatchObject({ clientId: BLING, reports: [], artifacts: [] });
    expect((await targets.get(BLING)).profile).toBeNull();
  });
});
