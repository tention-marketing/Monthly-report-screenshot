import { describe, expect, it, vi } from "vitest";
import { legacyWeeklyV1Fixture, NOW } from "../test-support/legacy-weekly-v1.js";
import { buildReportDocumentModel } from "./report-document.js";

/**
 * Weekly reports generated before the weekly-v2 format (template `tention-weekly-v1`) keep their stored PDF. Each
 * artifact is found by the report's source fingerprint, so the fingerprint of an already-generated v1 report must never
 * change: this value was recorded from the weekly-v1 code before weekly-v2 existed.
 */

describe("historical weekly-v1 reports keep their stored PDF", () => {
  it("computes exactly the fingerprint their artifact was stored under", async () => {
    const { report, storage } = await legacyWeeklyV1Fixture();
    expect(report.validation.errors).toEqual([]);
    const model = await buildReportDocumentModel(report, storage, NOW);
    expect(model.templateVersion).toBe("tention-weekly-v1");
    expect(model.sourceFingerprint).toBe(LEGACY_V1_FINGERPRINT);
  });
});

const LEGACY_V1_FINGERPRINT = "13436270110c158264df7fff7acc205181c9d8f056bc0f1bc480c2e7bb4ed2f2";

describe("historical weekly-v1 reports through the API", () => {
  async function seededApp() {
    const { buildApp } = await import("../app.js");
    const { InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository } = await import("@tention/report-domain");
    const { InMemoryPdfArtifactStorage } = await import("../storage/pdf-artifact-storage.js");
    const { clientReportTargetsInputSchema } = await import("@tention/report-schema");
    const { report: generated, storage } = await legacyWeeklyV1Fixture("generated");
    const repository = new InMemoryReportDraftRepository();
    const pdfStorage = new InMemoryPdfArtifactStorage();
    const targets = new InMemoryClientReportTargetsRepository();
    await targets.save("fixture-client", clientReportTargetsInputSchema.parse({ profile: { name: "Fixture Client", timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: "Abc123" }, sections: null } }), NOW);
    // Stored exactly as production holds them: generated with weekly-v1, its PDF saved under the v1 fingerprint.
    const stored = await repository.create({ ...generated, status: "generating" });
    const model = await buildReportDocumentModel(generated, storage, NOW);
    const bytes = Buffer.from("%PDF-1.4\n% historical weekly-v1 bytes\n%%EOF\n");
    const asset = await pdfStorage.put(`reports/${stored.id}/artifacts/11111111-1111-4111-8111-111111111111.pdf`, bytes);
    await repository.saveGeneratedArtifact({ ...stored, status: "generated", version: stored.version + 1 }, stored.version, { id: "11111111-1111-4111-8111-111111111111", reportId: stored.id, storageKey: asset.storageKey, mimeType: "application/pdf", byteSize: asset.byteSize, sha256: asset.sha256, sourceFingerprint: model.sourceFingerprint, templateVersion: "tention-weekly-v1", generatedAt: NOW.toISOString() });
    const render = vi.fn();
    const app = buildApp({ requireClientSetupReady: false, now: () => new Date(NOW), repository, clientReportTargetsRepository: targets, screenshotStorage: storage, pdfArtifactStorage: pdfStorage, pdfRenderer: { render, close: async () => undefined }, pdfDriveDelivery: null, googleDocSync: null });
    return { app, id: stored.id, bytes, render, repository };
  }

  it("serves the same stored PDF and artifact, never re-renders, and keeps it read-only", async () => {
    const { app, id, bytes, render, repository } = await seededApp();
    try {
      const artifact = await app.inject({ method: "GET", url: `/api/v1/report-drafts/${id}/pdf-artifact` });
      expect(artifact.statusCode).toBe(200);
      expect(artifact.json()).toMatchObject({ templateVersion: "tention-weekly-v1", id: "11111111-1111-4111-8111-111111111111" });
      const pdf = await app.inject({ method: "GET", url: `/api/v1/report-drafts/${id}/pdf?download=1` });
      expect(pdf.statusCode).toBe(200);
      expect(pdf.rawPayload.equals(bytes)).toBe(true);
      // Generating again returns the stored artifact; nothing is rendered.
      const report = (await app.inject({ method: "GET", url: `/api/v1/report-drafts/${id}` })).json();
      const again = await app.inject({ method: "POST", url: `/api/v1/report-drafts/${id}/auto-generate`, payload: { expectedVersion: report.version, expectedPeriod: { startDate: "2026-12-09", endDate: "2026-12-15" } } });
      expect(again.json().artifact.id).toBe("11111111-1111-4111-8111-111111111111");
      // It has no weekly-v1 renderer any more: preview refuses instead of rendering it in the new format.
      const preview = await app.inject({ method: "GET", url: `/api/v1/report-drafts/${id}/preview` });
      expect(preview.statusCode).toBe(409);
      expect(preview.json().error).toBe("REPORT_TEMPLATE_RETIRED");
      // Its plan cannot be edited (it never had one) and the record is unchanged.
      expect((await app.inject({ method: "PUT", url: `/api/v1/report-drafts/${id}/weekly-plan`, payload: { expectedVersion: report.version, nextWeekPlan: "x" } })).json().error).toBe("WEEKLY_CONTENT_INVALID");
      expect(render).not.toHaveBeenCalled();
      const after = await repository.getById(id);
      expect(after?.version).toBe(report.version);
      expect(after?.weeklyContent).toBeUndefined();
      expect((await repository.listArtifacts(id)).map(({ templateVersion }) => templateVersion)).toEqual(["tention-weekly-v1"]);
    } finally { await app.close(); }
  });
});
