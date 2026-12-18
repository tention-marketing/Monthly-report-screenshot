import {
  applyAutomatedValidation, applyClientProfileCurrency, applyReportEvent, createReportDraft, createWeeklyReportDraft, finalGenerationDataBlockers, ReportDomainError, ReportPersistenceError,
  replacementInvalidatesCaptureReview, replaceScreenshotAndInvalidateCaptureReview,
  upsertScreenshotMetadata, validateReportDraft, setWeeklyNextWeekPlan, withCurrentWeeklyTemplate, type ClientDeletionRepository, type ClientReportTargetsRepository, type ReportDraftRepository, type ReportEvent,
} from "@tention/report-domain";
import {
  clientReportSnapshot, clientSetupBlockers, type ClientSetupBlocker,
  reportMonthSchema, screenshotRecordSchema, screenshotSourceProofSchema, screenshotTypeSchema, sectionConfigurationSchema,
  capturedReportPeriodSchema, isoDateSchema, reportTypeOf, reportTypeSchema,
  reportCaptureSpecByScreenshotType, reportCaptureTypes, weeklySummary, isLegacyWeeklyReport, WEEKLY_NEXT_WEEK_PLAN_MAX_LENGTH, type WeeklySummaryIssue,
} from "@tention/report-schema";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z, ZodError } from "zod";
import { inspectPng } from "../storage/png.js";
import { ScreenshotStorageError, type ScreenshotStorage } from "../storage/screenshot-storage.js";
import { PdfArtifactStorageError, type PdfArtifactStorage } from "../storage/pdf-artifact-storage.js";
import { buildReportDocumentModel, pdfPageFor, ReportDocumentError, renderReportHtml, type ReportDocumentModel } from "../reports/report-document.js";
import { PdfRendererError, type PdfRenderer } from "../reports/pdf-renderer.js";
import { createHash } from "node:crypto";
import { createScreenshotSourceProof, homeCaptureMetricIssue, homeCaptureMetricIssues, matchesReportCaptureSpec, reportCover, type CoverIssue } from "@tention/report-schema";
import { loadPendingImport } from "../reports/automatic-capture-review.js";
import { REPORT_CAPTURE_SPEC_V1, reportPdfArtifactSchema, screenshotSectionMapping, type ReportDraft, type ReportPdfArtifact, type ScreenshotType } from "@tention/report-schema";
import { deliverArtifactToDrive, syncArtifactGoogleDoc, type PdfDriveDelivery, type ReportGoogleDocSync } from "../delivery/google-drive-delivery.js";
import { renderReportGoogleDocHtml } from "../reports/report-google-doc.js";
import { KeyedMutex } from "../concurrency.js";
import { assertReportPeriodConsistent, finalPdfFilename, ReportMonthMismatchError } from "../reports/report-month-safety.js";

interface RouteOptions {
  repository: ReportDraftRepository; clientReportTargetsRepository: ClientReportTargetsRepository;
  /** Atomic Delete Client (client setup + all its report records); null when this storage mode cannot provide it. */
  clientDeletionRepository: ClientDeletionRepository | null;
  screenshotStorage: ScreenshotStorage; pdfArtifactStorage: PdfArtifactStorage; pdfRenderer: PdfRenderer; pdfDriveDelivery?: PdfDriveDelivery | null; googleDocSync?: ReportGoogleDocSync | null; now: () => Date;
  /**
   * Monthly reports, final PDFs, Drive and Google Doc delivery exist only for a client whose setup is READY
   * (`clientSetupBlockers`). Production always enforces it; only fixtures for pre-onboarding behaviour turn it off.
   */
  requireClientSetupReady: boolean;
  /**
   * A report left "generating" longer than this (its process died mid-render) is marked failed by the next request,
   * so it can be retried, captured or deleted again. Rendering itself is bounded far below this.
   */
  generationStaleAfterMs?: number;
}

/** The client's setup is not READY: the exact missing items, never a partial report. */
export class ClientSetupIncompleteError extends Error {
  readonly code = "CLIENT_SETUP_INCOMPLETE";
  constructor(readonly clientId: string, readonly blockers: ClientSetupBlocker[]) {
    super(`Client setup is incomplete. Missing: ${blockers.map(({ message }) => message).join(" ")}`);
  }
}

/** Name and timezone may be omitted when the client has a canonical profile; they are then taken from it. */
const clientRequestSchema = z.object({
  id: z.string().min(1), name: z.string().min(1).optional(), timezone: z.string().min(1).optional(),
}).strict();
/**
 * Monthly (unchanged request shape; reportType may be omitted) or weekly: the Week Ending (last completed day in the
 * client's timezone); the week is end−6 … end. A start date is optional and must then equal end−6.
 */
const monthlyCreateRequestSchema = z.object({
  client: clientRequestSchema, reportType: z.literal("monthly").optional(), reportMonth: reportMonthSchema, sections: sectionConfigurationSchema,
}).strict();
const weeklyCreateRequestSchema = z.object({
  client: clientRequestSchema, reportType: z.literal("weekly"), periodEnd: isoDateSchema.optional(), periodStart: isoDateSchema.optional(), sections: sectionConfigurationSchema,
}).strict().refine((value) => Boolean(value.periodEnd || value.periodStart), { message: "A weekly report needs its Week Ending (periodEnd).", path: ["periodEnd"] });
const createRequestSchema = z.union([monthlyCreateRequestSchema, weeklyCreateRequestSchema]);
const eventRequestSchema = z.object({ event: z.enum([
  "START_DATA_FETCH", "DATA_FETCH_SUCCEEDED", "DATA_FETCH_FAILED", "MARK_CAPTURES_INCOMPLETE",
  "SUBMIT_FOR_REVIEW", "APPROVE", "START_GENERATION", "GENERATION_SUCCEEDED",
  "GENERATION_FAILED", "RESET_TO_DRAFT", "MIGRATE_LEGACY_GENERATED_CAPTURE_REVIEW",
]), expectedVersion: z.number().int().positive() }).strict();
const deleteRequestSchema = z.object({ expectedVersion: z.number().int().positive() }).strict();
const captureProofHeaderSchema = z.string().min(2).transform((value, context) => {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "x-capture-proof must contain JSON." });
    return z.NEVER;
  }
  const proof = screenshotSourceProofSchema.safeParse(parsed);
  if (!proof.success) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "x-capture-proof does not match the capture proof contract." });
    return z.NEVER;
  }
  return proof.data;
});
const imageUploadHeadersSchema = z.object({
  "x-expected-version": z.coerce.number().int().positive(),
  "x-period-confirmed": z.literal("true"),
  "x-source-url": z.string().url().optional(),
  "x-capture-proof": captureProofHeaderSchema,
}).passthrough();
/** Automatic captures are stored with this origin: machine-validated evidence that a human may optionally approve. */
const AUTOMATIC_CAPTURE_ORIGIN = "live_acceptance_import" as const;
const automaticImageHeadersSchema = imageUploadHeadersSchema.extend({
  "x-expected-client-id": z.string().min(1),
  "x-expected-report-month": z.string().regex(/^\d{4}-\d{2}$/),
  /** Required for weekly reports: the exact week the extension captured for. */
  "x-expected-report-type": reportTypeSchema.optional(),
  "x-expected-period-start": isoDateSchema.optional(),
  "x-expected-period-end": isoDateSchema.optional(),
});
/** Weekly captures carry their exact week; monthly captures carry nothing new, so their records are unchanged. */
function capturedPeriodStamp(draft: ReportDraft): { reportPeriod?: { startDate: string; endDate: string } } {
  return reportTypeOf(draft) === "weekly" ? { reportPeriod: { startDate: draft.period.startDate, endDate: draft.period.endDate } } : {};
}
const reviewRequestSchema = z.object({ expectedVersion: z.number().int().positive(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const listQuerySchema = z.object({
  clientId: z.string().min(1).optional(),
  year: z.coerce.number().int().min(2000).max(9999).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  reportType: reportTypeSchema.optional(),
  periodStart: isoDateSchema.optional(),
  periodEnd: isoDateSchema.optional(),
  /** Most recent first; absent returns every match (the pre-weekly behaviour). */
  limit: z.coerce.number().int().min(1).max(500).optional(),
}).strict();

export const reportDraftRoutes: FastifyPluginAsync<RouteOptions> = async (app, options) => {
  // Per-report keys only: one report's Drive/Doc writes never wait for another report's.
  const deliveryLocks = new KeyedMutex();
  app.get("/report-drafts", async (request, reply) => {
    try {
      const query = listQuerySchema.parse(request.query);
      const drafts = (await options.repository.list())
        .filter((draft) => query.clientId === undefined || draft.client.id === query.clientId)
        .filter((draft) => query.year === undefined || draft.reportMonth.year === query.year)
        .filter((draft) => query.month === undefined || draft.reportMonth.month === query.month)
        .filter((draft) => query.reportType === undefined || reportTypeOf(draft) === query.reportType)
        .filter((draft) => query.periodStart === undefined || draft.period.startDate === query.periodStart)
        .filter((draft) => query.periodEnd === undefined || draft.period.endDate === query.periodEnd)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
      return query.limit === undefined ? drafts : drafts.slice(0, query.limit);
    } catch (error) { return sendError(reply, error); }
  });

  app.post("/report-drafts", async (request, reply) => {
    try {
      const body = createRequestSchema.parse(request.body);
      // A READY client's report freezes the client setup it was created with (conversion metric, Klaviyo account).
      const ready = await ensureClientSetupReady(body.client.id);
      const client = await resolveReportClient(body.client, options.clientReportTargetsRepository);
      if (!client.ok) return reply.code(client.status).send({ error: client.error, message: client.message });
      const reportClient = ready ? clientReportSnapshot(ready) : client.value;
      // Weekly and monthly reports share the same client configuration; only the period rules differ.
      const draft = body.reportType === "weekly"
        ? createWeeklyReportDraft({ client: reportClient, periodStart: body.periodStart ?? null, periodEnd: body.periodEnd ?? null, sections: body.sections }, { now: options.now() })
        : createReportDraft({ client: reportClient, reportMonth: body.reportMonth, sections: body.sections }, { now: options.now() });
      const creationBlocker = draft.validation.errors.find(({ code }) =>
        code === "REPORT_MONTH_INCOMPLETE" || code === "REPORT_PERIOD_INCOMPLETE" || code === "INVALID_CLIENT_TIMEZONE");
      if (creationBlocker) return reply.code(400).send({ error: creationBlocker.code, message: creationBlocker.message });
      try {
        const stored = await options.repository.create(draft, { requireClientSetup: Boolean(ready) });
        return reply.code(201).send(stored);
      } catch (error) {
        // Two teammates creating the same report at once: the database keeps exactly one; the other request is told
        // which canonical report exists, so it opens that one instead of making a copy.
        if (error instanceof ReportPersistenceError && error.code === "REPORT_DRAFT_ALREADY_EXISTS") {
          const existing = await options.repository.findByIdentity(draft);
          return reply.code(409).send({ error: error.code, message: error.message, existingReportId: existing?.id ?? null, existingReportVersion: existing?.version ?? null });
        }
        throw error;
      }
    } catch (error) { return sendError(reply, error); }
  });

  app.get<{ Params: { id: string } }>("/report-drafts/:id", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      return draft ?? reply.code(404).send({ error: "REPORT_NOT_FOUND" });
    } catch (error) { return sendError(reply, error); }
  });

  app.delete<{ Params: { id: string } }>("/report-drafts/:id", async (request, reply) => {
    try {
      const { expectedVersion } = deleteRequestSchema.parse(request.body);
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      ensureExpectedVersion(draft.version, expectedVersion);
      await deleteReportOwnedData(draft, expectedVersion);
      return { deleted: true };
    } catch (error) { return sendError(reply, error); }
  });

  // Deletes one report and only what that report owns: its row, lifecycle history, screenshot metadata and files, local
  // PDF artifacts and their delivery metadata (rows cascade). The client, its setup and sources, and every other
  // month's report are separate records and are never touched. Google Drive/Docs files are never deleted here: no safe
  // Drive delete contract exists, so the response says which Drive files were left in place.
  app.delete<{ Params: { clientId: string; reportId: string } }>("/clients/:clientId/reports/:reportId", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.reportId);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND", message: "This report no longer exists." });
      if (draft.client.id !== request.params.clientId) return reply.code(409).send({ error: "REPORT_CLIENT_MISMATCH", message: "This report belongs to another client." });
      if (draft.status === "generating") return reply.code(409).send({ error: "REPORT_DELETE_BLOCKED_GENERATING", message: "This report is currently generating. Try again after generation finishes." });
      const driveFilesRetained = await deleteReportOwnedData(draft, draft.version);
      return { deleted: true, reportId: draft.id, clientId: draft.client.id, reportMonth: draft.reportMonth, driveFilesDeleted: false, driveFilesRetained };
    } catch (error) { return sendError(reply, error); }
  });

  /** Removes the report (version-checked, so a report that started generating meanwhile is refused) and its local assets; returns the Drive files left untouched. */
  async function deleteReportOwnedData(draft: ReportDraft, expectedVersion: number): Promise<number> {
    const artifacts = await options.repository.listArtifacts(draft.id);
    await options.repository.delete(draft.id, expectedVersion);
    await removeLocalReportAssets(draft, artifacts);
    return retainedDriveFiles(artifacts);
  }

  /**
   * After the report rows are gone: its local screenshot files and local PDF files (keys recorded on those rows only).
   * Best effort and logged; Google Drive files and Google Docs are never deleted.
   */
  async function removeLocalReportAssets(draft: ReportDraft, artifacts: readonly ReportPdfArtifact[]): Promise<void> {
    const storageKeys = [...new Set(draft.screenshots.flatMap(({ storageKey }) => storageKey ? [storageKey] : []))];
    await Promise.all(storageKeys.map(async (storageKey) => {
      try { await options.screenshotStorage.delete(storageKey); }
      catch (error) { app.log.warn({ error, reportId: draft.id, storageKey }, "Report screenshot asset cleanup failed."); }
    }));
    await Promise.all(artifacts.filter(({ reportId }) => reportId === draft.id).map(({ storageKey }) => options.pdfArtifactStorage.delete(storageKey).catch((error) => app.log.warn({ error, reportId: draft.id, storageKey }, "Report PDF artifact cleanup failed."))));
  }

  // Delete Client: the client (by its stable ID only) and every record that belongs only to it, in one atomic step —
  // client setup (profile, timezone, currency, conversion metric, verified Klaviyo account and sources), its reports,
  // their lifecycle history, screenshot metadata and PDF artifact rows with Drive / Google Doc metadata. Nothing is
  // deleted if any part fails, or while one of its reports is generating. After the commit, the local screenshot and
  // PDF files recorded on those reports are removed exactly as Delete Report removes them. Google Drive files and
  // Google Docs are never deleted; the response says how many were left in place.
  app.delete<{ Params: { clientId: string } }>("/clients/:clientId", async (request, reply) => {
    const clientId = request.params.clientId.trim();
    if (!clientId) return reply.code(400).send({ error: "INVALID_REQUEST", message: "A client ID is required." });
    if (!options.clientDeletionRepository) return reply.code(500).send({ error: "CLIENT_DELETE_UNAVAILABLE", message: "Client deletion is not available for this storage configuration." });
    let deleted: Awaited<ReturnType<ClientDeletionRepository["deleteClient"]>>;
    try { deleted = await options.clientDeletionRepository.deleteClient(clientId); }
    catch (error) {
      const code = error instanceof ReportPersistenceError ? error.code : "CLIENT_DELETE_FAILED";
      if (code === "CLIENT_NOT_FOUND") return reply.code(404).send({ error: code, message: "This client no longer exists." });
      if (code === "CLIENT_DELETE_BLOCKED_GENERATING") return reply.code(409).send({ error: code, message: "A report for this client is currently generating. Try again after generation finishes." });
      if (code === "PERSISTENCE_DATA_INVALID") return reply.code(409).send({ error: "CLIENT_DELETE_INTEGRITY_ERROR", message: "A stored record of this client could not be read. Nothing was deleted." });
      app.log.error({ error, clientId }, "Client deletion failed; nothing was deleted.");
      return reply.code(500).send({ error: "CLIENT_DELETE_FAILED", message: "Client could not be deleted. Nothing was deleted." });
    }
    for (const report of deleted.reports) await removeLocalReportAssets(report, deleted.artifacts);
    return {
      deleted: true, clientId: deleted.clientId,
      reportIds: deleted.reports.map(({ id }) => id), reportsDeleted: deleted.reports.length,
      driveFilesDeleted: false, driveFilesRetained: retainedDriveFiles(deleted.artifacts),
    };
  });

  // Applies the client's saved, verified profile currency to this report's frozen currency. The value is never taken
  // from the request; the reload must show that nothing but the currency (and version) changed.
  app.post<{ Params: { id: string } }>("/report-drafts/:id/client-currency", async (request, reply) => {
    try {
      const { expectedVersion } = z.object({ expectedVersion: z.number().int().positive() }).strict().parse(request.body);
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      ensureExpectedVersion(draft.version, expectedVersion);
      const profile = (await options.clientReportTargetsRepository.get(draft.client.id)).profile;
      if (!profile || profile.name !== draft.client.name || profile.timezone !== draft.client.timezone) return reply.code(409).send({ error: "CLIENT_CONFIGURATION_MISMATCH", message: "The report's client does not match the saved client profile." });
      const updated = applyClientProfileCurrency(draft, profile.currency, { now: options.now() });
      if (updated === draft) return draft;
      const saved = await options.repository.save(updated, expectedVersion);
      const unchanged = (value: ReportDraft) => JSON.stringify({ id: value.id, client: { ...value.client, currency: null }, reportMonth: value.reportMonth, period: value.period, status: value.status, sections: value.sections, screenshots: value.screenshots, createdAt: value.createdAt });
      if (saved.client.currency !== profile.currency || unchanged(saved) !== unchanged(draft)) throw new ReportPersistenceError("PERSISTENCE_DATA_INVALID", "The saved report changed more than its currency.");
      return saved;
    } catch (error) { return sendError(reply, error); }
  });

  app.post<{ Params: { id: string } }>("/report-drafts/:id/validate", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      return validateReportDraft(draft, { now: options.now() });
    } catch (error) { return sendError(reply, error); }
  });

  app.get<{ Params: { id: string } }>("/report-drafts/:id/history", async (request, reply) => {
    try {
      return await options.repository.getHistory(request.params.id);
    } catch (error) { return sendError(reply, error); }
  });

  app.put<{ Params: { id: string; type: string }; Body: Buffer }>("/report-drafts/:id/screenshots/:type/image", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      const routeType = parseScreenshotType(request.params.type);
      const headers = imageUploadHeadersSchema.parse(request.headers);
      await verifyListingScopeTarget(routeType, draft.client.id, headers["x-capture-proof"], options.clientReportTargetsRepository);
      if (!Buffer.isBuffer(request.body)) throw new ScreenshotStorageError("INVALID_SCREENSHOT_CONTENT", "Screenshot upload must contain PNG bytes.");
      const dimensions = inspectPng(request.body);
      const expectedVersion = headers["x-expected-version"];
      ensureExpectedVersion(draft.version, expectedVersion);
      const capturedAt = options.now().toISOString();
      const assetId = crypto.randomUUID();
      const storageKey = `reports/${draft.id}/${routeType}/${assetId}.png`;
      const previous = draft.screenshots.find(({ type }) => type === routeType);
      let savedStorageKey: string | null = null;
      let metadataSaveCompleted = false;
      try {
        const asset = await options.screenshotStorage.put(storageKey, request.body);
        savedStorageKey = asset.storageKey;
        const screenshot = screenshotRecordSchema.parse({
          id: assetId, clientId: draft.client.id, reportMonth: draft.reportMonth, ...capturedPeriodStamp(draft), type: routeType,
          capturedAt, sourceUrl: normalizeSourceUrl(headers["x-source-url"]),
          width: dimensions.width, height: dimensions.height, approved: true, approvedAt: capturedAt, captureOrigin: "extension_manual",
          periodConfirmed: true, storageKey: asset.storageKey, mimeType: "image/png",
          byteSize: asset.byteSize, sha256: asset.sha256,
          sourceProof: headers["x-capture-proof"],
        });
        const invalidatesCaptureReview = replacementInvalidatesCaptureReview(draft, routeType);
        const updated = invalidatesCaptureReview
          ? replaceScreenshotAndInvalidateCaptureReview(draft, screenshot, routeType, { now: options.now() })
          : upsertScreenshotMetadata(draft, screenshot, routeType, { now: options.now() });
        ensureCaptureSourceAccepted(updated.validation);
        const saved = invalidatesCaptureReview
          ? await options.repository.saveWithLifecycleEvent(updated, expectedVersion, "MARK_CAPTURES_INCOMPLETE")
          : await options.repository.save(updated, expectedVersion);
        metadataSaveCompleted = true;
        const persistedScreenshot = saved.screenshots.find(({ type }) => type === routeType);
        if (!persistedScreenshot || persistedScreenshot.id !== screenshot.id || persistedScreenshot.sha256 !== screenshot.sha256
          || !persistedScreenshot.approved || !persistedScreenshot.periodConfirmed
          || JSON.stringify(persistedScreenshot.sourceProof) !== JSON.stringify(screenshot.sourceProof)) {
          throw new ReportPersistenceError("PERSISTENCE_DATA_INVALID", "Saved screenshot could not be confirmed in the canonical report draft.");
        }
        if (previous?.storageKey && previous.storageKey !== asset.storageKey) {
          void options.screenshotStorage.delete(previous.storageKey).catch(() => undefined);
        }
        return {
          reportId: saved.id,
          screenshotType: routeType,
          screenshotRecordId: persistedScreenshot.id,
          approvalStatus: "approved" as const,
          sha256: persistedScreenshot.sha256!,
          sourceProofAccepted: true as const,
          report: saved,
        };
      } catch (error) {
        if (savedStorageKey && !metadataSaveCompleted) await options.screenshotStorage.delete(savedStorageKey).catch(() => undefined);
        throw error;
      }
    } catch (error) { return sendError(reply, error); }
  });

  /**
   * One automatic-capture section, persisted the moment it passes: the canonical report keeps it immediately, so a
   * later section's failure never loses it. The record is a machine-validated automatic capture — never a human
   * approval (`approved` stays false). The server re-checks the report identity the extension captured for (client,
   * month, version), that the section is an enabled automatic section, the source proof and its exact period, the
   * Klaviyo source URL, the PNG, and uniqueness against every other section. Final generation re-verifies the bytes.
   */
  app.put<{ Params: { id: string; type: string }; Body: Buffer }>("/report-drafts/:id/screenshots/:type/automatic-image", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND", message: "This report no longer exists." });
      const routeType = parseScreenshotType(request.params.type);
      const headers = automaticImageHeadersSchema.parse(request.headers);
      if (headers["x-expected-client-id"] !== draft.client.id) return reply.code(409).send({ error: "REPORT_CLIENT_MISMATCH", message: "This capture was made for another client; it was not saved." });
      if (headers["x-expected-report-month"] !== `${draft.reportMonth.year}-${String(draft.reportMonth.month).padStart(2, "0")}`) return reply.code(409).send({ error: "REPORT_MONTH_MISMATCH", message: "This capture was made for another report month; it was not saved." });
      // A weekly capture must name this exact week; a monthly report never accepts a weekly capture.
      if ((headers["x-expected-report-type"] ?? "monthly") !== reportTypeOf(draft)) return reply.code(409).send({ error: "REPORT_TYPE_MISMATCH", message: `This capture was made for a ${headers["x-expected-report-type"] ?? "monthly"} report; this is a ${reportTypeOf(draft)} report. It was not saved.` });
      if (reportTypeOf(draft) === "weekly" && (headers["x-expected-period-start"] !== draft.period.startDate || headers["x-expected-period-end"] !== draft.period.endDate)) return reply.code(409).send({ error: "REPORT_PERIOD_MISMATCH", message: "This capture was made for another reporting week; it was not saved." });
      // Idempotent retry: the canonical report already holds exactly these bytes with exactly this proof for this
      // section (e.g. the response to an earlier attempt was lost to a timeout). Nothing is written again.
      const replayed = automaticCaptureReplay(draft, routeType, request.body, headers["x-capture-proof"]);
      if (replayed) return replayed;
      ensureExpectedVersion(draft.version, headers["x-expected-version"]);
      if (draft.status === "generating") return reply.code(409).send({ error: "REPORT_GENERATING", message: "A final report is being generated; captures cannot change now." });
      // Each report accepts exactly its own capture contract: monthly its enabled automatic sections (unchanged), weekly
      // the weekly contract. A weekly-only capture is never accepted on a monthly report, nor a monthly-only one on a weekly report.
      const spec = reportCaptureTypes(draft).includes(routeType) ? reportCaptureSpecByScreenshotType[routeType] : undefined;
      const sectionState = spec ? (reportTypeOf(draft) === "weekly" ? "required" : draft.sections[spec.key]) : undefined;
      if (!spec || spec.automationStatus !== "auto" || sectionState === undefined || sectionState === "disabled") {
        return reply.code(409).send({ error: "AUTOMATIC_SECTION_NOT_ENABLED", message: `${routeType} is not an enabled automatic section of this report.` });
      }
      const proof = headers["x-capture-proof"];
      const expectedPeriod = JSON.stringify(createScreenshotSourceProof(routeType, draft.period).expectedPeriod);
      if (!matchesReportCaptureSpec(routeType, proof) || JSON.stringify(proof.expectedPeriod) !== expectedPeriod || JSON.stringify(proof.observedPeriod) !== expectedPeriod) {
        return reply.code(409).send({ error: "REPORT_PERIOD_NOT_CONFIRMED", message: `The ${routeType} source proof does not show this report's exact period and source.` });
      }
      // A Klaviyo Home capture is stored only under this report's own conversion metric: a report never mixes two.
      const metricIssue = homeCaptureMetricIssue(draft, routeType, proof, (await options.clientReportTargetsRepository.get(draft.client.id)).profile?.conversionMetric?.label ?? null);
      if (metricIssue) return reply.code(409).send({ error: "HOME_CAPTURE_CONVERSION_METRIC_MISMATCH", message: `The ${routeType} capture was not saved. ${metricIssue}` });
      const sourceUrl = normalizeSourceUrl(headers["x-source-url"]);
      if (!sourceUrl || !sourceUrl.startsWith("https://www.klaviyo.com/")) return reply.code(409).send({ error: "SCREENSHOT_SOURCE_URL_INVALID", message: `The ${routeType} capture did not come from a verified Klaviyo page.` });
      if (!Buffer.isBuffer(request.body)) throw new ScreenshotStorageError("INVALID_SCREENSHOT_CONTENT", "Screenshot upload must contain PNG bytes.");
      const dimensions = inspectPng(request.body);
      const incomingSha = createHash("sha256").update(request.body).digest("hex");
      if (draft.screenshots.some((shot) => shot.type !== routeType && shot.sha256 === incomingSha)) throw new ReportDomainError("DUPLICATE_SCREENSHOT_SOURCE", `${routeType} duplicates another section's screenshot.`);
      const capturedAt = options.now().toISOString();
      const assetId = crypto.randomUUID();
      const previous = draft.screenshots.find(({ type }) => type === routeType);
      let savedStorageKey: string | null = null; let metadataSaveCompleted = false;
      try {
        const asset = await options.screenshotStorage.put(`reports/${draft.id}/${routeType}/${assetId}.png`, request.body);
        savedStorageKey = asset.storageKey;
        if (asset.sha256 !== incomingSha) throw new ScreenshotStorageError("STORAGE_ERROR", "Stored screenshot bytes do not match the upload.");
        const screenshot = screenshotRecordSchema.parse({
          id: assetId, clientId: draft.client.id, reportMonth: draft.reportMonth, ...capturedPeriodStamp(draft), type: routeType, capturedAt, sourceUrl,
          width: dimensions.width, height: dimensions.height, approved: false, approvedAt: null, captureOrigin: AUTOMATIC_CAPTURE_ORIGIN,
          periodConfirmed: true, storageKey: asset.storageKey, mimeType: "image/png", byteSize: asset.byteSize, sha256: asset.sha256,
          sourceProof: proof, automatedValidatedAt: null,
        });
        const invalidates = replacementInvalidatesCaptureReview(draft, routeType);
        const updated = invalidates
          ? replaceScreenshotAndInvalidateCaptureReview(draft, screenshot, routeType, { now: options.now() })
          : upsertScreenshotMetadata(draft, screenshot, routeType, { now: options.now() });
        ensureCaptureSourceAccepted(updated.validation);
        const saved = invalidates
          ? await options.repository.saveWithLifecycleEvent(updated, headers["x-expected-version"], "MARK_CAPTURES_INCOMPLETE")
          : await options.repository.save(updated, headers["x-expected-version"]);
        metadataSaveCompleted = true;
        const persisted = saved.screenshots.find(({ type }) => type === routeType);
        if (!persisted || persisted.id !== screenshot.id || persisted.sha256 !== screenshot.sha256 || persisted.approved || persisted.captureOrigin !== AUTOMATIC_CAPTURE_ORIGIN
          || !persisted.periodConfirmed || JSON.stringify(persisted.sourceProof) !== JSON.stringify(screenshot.sourceProof)) {
          throw new ReportPersistenceError("PERSISTENCE_DATA_INVALID", "Saved automatic capture could not be confirmed in the canonical report.");
        }
        if (previous?.storageKey && previous.storageKey !== asset.storageKey) void options.screenshotStorage.delete(previous.storageKey).catch(() => undefined);
        return { reportId: saved.id, clientId: saved.client.id, reportMonth: saved.reportMonth, ...(reportTypeOf(saved) === "weekly" ? { reportType: "weekly" as const, period: { startDate: saved.period.startDate, endDate: saved.period.endDate } } : {}), screenshotType: routeType, screenshotRecordId: persisted.id, captureStatus: "automatic_pass" as const, sha256: persisted.sha256!, report: saved };
      } catch (error) {
        if (savedStorageKey && !metadataSaveCompleted) await options.screenshotStorage.delete(savedStorageKey).catch(() => undefined);
        throw error;
      }
    } catch (error) { return sendError(reply, error); }
  });

  function automaticCaptureAck(saved: ReportDraft, routeType: ScreenshotType, persisted: ReportDraft["screenshots"][number], extra: Record<string, unknown> = {}) {
    return { reportId: saved.id, clientId: saved.client.id, reportMonth: saved.reportMonth, ...(reportTypeOf(saved) === "weekly" ? { reportType: "weekly" as const, period: { startDate: saved.period.startDate, endDate: saved.period.endDate } } : {}), screenshotType: routeType, screenshotRecordId: persisted.id, captureStatus: "automatic_pass" as const, sha256: persisted.sha256, report: saved, ...extra };
  }
  function automaticCaptureReplay(draft: ReportDraft, routeType: ScreenshotType, body: unknown, proof: unknown) {
    if (!Buffer.isBuffer(body)) return null;
    const existing = draft.screenshots.find(({ type }) => type === routeType);
    if (!existing?.sha256 || existing.captureOrigin !== AUTOMATIC_CAPTURE_ORIGIN || !existing.periodConfirmed) return null;
    if (existing.sha256 !== createHash("sha256").update(body).digest("hex") || JSON.stringify(existing.sourceProof) !== JSON.stringify(proof)) return null;
    return automaticCaptureAck(draft, routeType, existing, { idempotentReplay: true });
  }

  /** Optional human review of a saved automatic capture: view it. Never required for automatic finalization. */
  app.get<{ Params: { id: string; type: string } }>("/report-drafts/:id/screenshots/:type/pending-image", async (request, reply) => {
    try {
      const { draft, screenshot, bytes } = await loadPendingImport(options.repository, options.screenshotStorage, request.params.id, request.params.type);
      return reply.type("image/png").header("cache-control", "no-store").header("x-report-id", draft.id).header("x-screenshot-type", screenshot.type).header("x-screenshot-sha256", screenshot.sha256!).send(bytes);
    } catch (error) {
      return reply.code(400).send({ error: "IMPORTED_SCREENSHOT_REVIEW_REJECTED", message: error instanceof Error ? error.message : "The saved capture could not be loaded for review." });
    }
  });
  /** Optional human review: record a human approval of one saved automatic capture (same bytes, same proof). */
  app.post<{ Params: { id: string; type: string } }>("/report-drafts/:id/screenshots/:type/review", async (request, reply) => {
    try {
      const { expectedVersion, expectedSha256 } = reviewRequestSchema.parse(request.body);
      const { draft, screenshot, bytes } = await loadPendingImport(options.repository, options.screenshotStorage, request.params.id, request.params.type);
      if (draft.version !== expectedVersion) return reply.code(409).send({ error: "REPORT_VERSION_CONFLICT", message: "The report changed while this capture was being reviewed." });
      if (screenshot.sha256 !== expectedSha256 || createHash("sha256").update(bytes).digest("hex") !== expectedSha256) return reply.code(409).send({ error: "SCREENSHOT_SHA256_MISMATCH", message: "The saved capture changed while it was being reviewed." });
      const reviewedAt = options.now();
      const updated = upsertScreenshotMetadata(draft, { ...screenshot, approved: true, approvedAt: reviewedAt.toISOString() }, screenshot.type, { now: reviewedAt });
      const saved = await options.repository.save(updated, expectedVersion);
      const persisted = saved.screenshots.find(({ type }) => type === screenshot.type);
      if (!persisted || persisted.id !== screenshot.id || persisted.sha256 !== expectedSha256 || !persisted.approved || persisted.captureOrigin !== AUTOMATIC_CAPTURE_ORIGIN) {
        return reply.code(500).send({ error: "IMPORTED_REVIEW_PERSISTENCE_FAILED", message: "The canonical report did not confirm the reviewed capture." });
      }
      return { reportId: saved.id, screenshotType: screenshot.type, screenshotRecordId: persisted.id, approvalStatus: "approved" as const, sha256: persisted.sha256!, sourceProofAccepted: true as const, report: saved };
    } catch (error) {
      if (error instanceof ReportPersistenceError && error.code === "REPORT_VERSION_CONFLICT") return reply.code(409).send({ error: error.code, message: "The report changed while this capture was being reviewed. Reload and try again." });
      if (error instanceof ZodError) return reply.code(400).send({ error: "INVALID_IMPORTED_REVIEW_REQUEST", message: "Review request did not include a valid report version and SHA-256." });
      return reply.code(400).send({ error: "IMPORTED_SCREENSHOT_REVIEW_REJECTED", message: error instanceof Error ? error.message : "The saved capture could not be approved." });
    }
  });

  app.get<{ Params: { id: string; type: string } }>("/report-drafts/:id/screenshots/:type/image", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      const routeType = parseScreenshotType(request.params.type);
      const screenshot = draft.screenshots.find(({ type }) => type === routeType);
      if (!screenshot?.approved || !screenshot.periodConfirmed || !screenshot.storageKey || screenshot.mimeType !== "image/png" || !screenshot.sha256 || !screenshot.byteSize) {
        throw new ScreenshotStorageError("SCREENSHOT_NOT_FOUND", "Screenshot image was not found.");
      }
      const asset = await options.screenshotStorage.get(screenshot.storageKey);
      if (!asset) throw new ScreenshotStorageError("SCREENSHOT_NOT_FOUND", "Screenshot image was not found.");
      if (asset.sha256 !== screenshot.sha256 || asset.byteSize !== screenshot.byteSize) {
        throw new ScreenshotStorageError("STORAGE_ERROR", "Stored screenshot asset does not match its metadata.");
      }
      return reply.type("image/png").header("cache-control", "no-store").send(asset.bytes);
    } catch (error) { return sendError(reply, error); }
  });

  app.get<{ Params: { id: string } }>("/report-drafts/:id/preview", async (request, reply) => {
    try {
      const draft = await requirePreviewableDraft(options.repository, request.params.id);
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      if (model.legacyWeekly) return reply.code(409).send({ error: "REPORT_TEMPLATE_RETIRED", message: "This weekly report was generated with the retired weekly-v1 format. Its stored PDF is kept unchanged; open the PDF instead." });
      return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").header("content-security-policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'").send(renderReportHtml(model));
    } catch (error) { return sendError(reply, error); }
  });

  app.get<{ Params: { id: string } }>("/report-drafts/:id/pdf-artifact", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      const artifact = await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
      if (!artifact) return reply.code(404).send({ error: "PDF_ARTIFACT_STALE", message: "No current generated PDF exists for the reviewed screenshot set." });
      return artifact;
    } catch (error) { return sendError(reply, error); }
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>("/report-drafts/:id/pdf", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      const artifact = await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
      if (!artifact) return reply.code(404).send({ error: "PDF_ARTIFACT_STALE", message: "No current generated PDF exists for the reviewed screenshot set." });
      const bytes = await options.pdfArtifactStorage.get(artifact.storageKey);
      if (!bytes || bytes.sha256 !== artifact.sha256 || bytes.byteSize !== artifact.byteSize) throw new PdfArtifactStorageError("PDF_ARTIFACT_STORAGE_ERROR", "Generated PDF artifact is unavailable.");
      const disposition = request.query.download === "1" ? "attachment" : "inline";
      return reply.type("application/pdf").header("cache-control", "no-store").header("content-disposition", `${disposition}; filename="${finalPdfFilename(draft)}"`).send(bytes.bytes);
    } catch (error) { return sendError(reply, error); }
  });

  // Retries the Google Drive archive copy from the already-generated canonical PDF; never re-renders or recaptures.
  app.post<{ Params: { id: string } }>("/report-drafts/:id/pdf-artifact/drive-delivery", async (request, reply) => {
    try {
      if (!options.pdfDriveDelivery) return reply.code(503).send({ error: "DRIVE_NOT_CONFIGURED", message: "Google Drive delivery is not configured." });
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      await ensureClientSetupReady(draft.client.id);
      assertReportPeriodConsistent(draft);
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      const artifact = await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
      if (!artifact) return reply.code(404).send({ error: "PDF_ARTIFACT_STALE", message: "No current generated PDF exists for the reviewed screenshot set." });
      const bytes = await options.pdfArtifactStorage.get(artifact.storageKey);
      if (!bytes || bytes.sha256 !== artifact.sha256 || bytes.byteSize !== artifact.byteSize) throw new PdfArtifactStorageError("PDF_ARTIFACT_STORAGE_ERROR", "Generated PDF artifact is unavailable.");
      return await deliverToDrive(draft, artifact, bytes.bytes);
    } catch (error) { return sendError(reply, error); }
  });

  // Writes (or, with force, overwrites an edited) editable Google Doc from the current approved report model. The
  // canonical PDF for that exact model must already exist; nothing is re-rendered, recaptured, or regenerated.
  app.post<{ Params: { id: string }; Body: { force?: boolean } | undefined }>("/report-drafts/:id/pdf-artifact/google-doc", async (request, reply) => {
    try {
      if (!options.googleDocSync) return reply.code(503).send({ error: "GOOGLE_DOC_NOT_CONFIGURED", message: "Google Doc delivery is not configured." });
      const { force } = z.object({ force: z.boolean().optional() }).strict().parse(request.body ?? {});
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      await ensureClientSetupReady(draft.client.id);
      assertReportPeriodConsistent(draft);
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      const artifact = await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
      if (!artifact) return reply.code(404).send({ error: "PDF_ARTIFACT_STALE", message: "Generate the PDF for the approved report before creating its Google Doc." });
      return await syncGoogleDoc(draft, artifact, model, force ?? false);
    } catch (error) { return sendError(reply, error); }
  });

  /**
   * Explicit adoption of an existing same-named Doc that Tention found in the month folder but could not prove was its
   * own. Only the exact candidate recorded on the current artifact can be adopted; the sync re-verifies its name, month
   * folder, native Google Docs type and that it is the only copy, then writes this report and Tention's marker into it.
   */
  app.post<{ Params: { id: string }; Body: { docId?: string } }>("/report-drafts/:id/pdf-artifact/google-doc/adopt", async (request, reply) => {
    try {
      if (!options.googleDocSync) return reply.code(503).send({ error: "GOOGLE_DOC_NOT_CONFIGURED", message: "Google Doc delivery is not configured." });
      const { docId } = z.object({ docId: z.string().min(1).max(200) }).strict().parse(request.body ?? {});
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      await ensureClientSetupReady(draft.client.id);
      assertReportPeriodConsistent(draft);
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      const artifact = await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
      if (!artifact) return reply.code(404).send({ error: "PDF_ARTIFACT_STALE", message: "Generate the PDF for this report before adopting its Google Doc." });
      if (artifact.googleDoc?.googleDocCandidateId !== docId) return reply.code(409).send({ error: "GOOGLE_DOC_ADOPTION_REFUSED", message: "Only the existing Doc Tention found for this report's client and month can be adopted." });
      return await syncGoogleDoc(draft, artifact, model, false, docId);
    } catch (error) { return sendError(reply, error); }
  });

  /**
   * Drive and Doc writes for one report run one at a time in this process (a double click, a retry racing the
   * generation's own delivery). A request that waited behind an identical one returns that result instead of writing
   * again. Different reports never wait for each other. Across processes, the Drive layer converges duplicates.
   */
  async function deliveredWhileWaiting(draft: ReportDraft, before: ReportPdfArtifact, kind: "drive" | "doc"): Promise<ReportPdfArtifact | null> {
    const latest = (await options.repository.listArtifacts(draft.id)).find(({ id }) => id === before.id);
    if (!latest) return null;
    // Only a delivery recorded by the request we waited behind (the record changed meanwhile) counts.
    if (kind === "drive") return latest.driveDelivery?.driveUploadStatus === "uploaded" && JSON.stringify(latest.driveDelivery) !== JSON.stringify(before.driveDelivery ?? null) ? latest : null;
    return latest.googleDoc?.googleDocStatus === "synced" && JSON.stringify(latest.googleDoc) !== JSON.stringify(before.googleDoc ?? null) ? latest : null;
  }

  async function syncGoogleDoc(draft: ReportDraft, artifact: ReportPdfArtifact, model: ReportDocumentModel, force = false, adoptDocId: string | null = null): Promise<ReportPdfArtifact> {
    if (!options.googleDocSync) return artifact;
    return deliveryLocks.runExclusive(`doc:${draft.id}`, async (waited) => {
      // An explicit overwrite (force) or adoption is always performed; a plain sync just completed by the request ahead is not repeated.
      const done = !waited || force || adoptDocId ? null : await deliveredWhileWaiting(draft, artifact, "doc");
      return done ?? syncGoogleDocNow(draft, artifact, model, force, adoptDocId);
    });
  }

  async function syncGoogleDocNow(draft: ReportDraft, artifact: ReportPdfArtifact, model: ReportDocumentModel, force: boolean, adoptDocId: string | null): Promise<ReportPdfArtifact> {
    const synced = await syncArtifactGoogleDoc(options.repository, options.googleDocSync!, draft, artifact, renderReportGoogleDocHtml(model), options.now, force, adoptDocId).catch(() => artifact);
    if (synced.googleDoc?.googleDocStatus === "failed") app.log.warn({ reportId: draft.id, artifactId: artifact.id, googleDocErrorCode: synced.googleDoc.googleDocErrorCode }, "Google Doc copy failed; the canonical PDF and screenshots are unaffected and it can be retried.");
    return synced;
  }

  /** Drive delivery after the canonical artifact is persisted: its outcome is recorded, and it never fails generation. */
  async function deliverToDrive(draft: ReportDraft, artifact: ReportPdfArtifact, bytes: Buffer): Promise<ReportPdfArtifact> {
    if (!options.pdfDriveDelivery) return artifact;
    return deliveryLocks.runExclusive(`drive:${draft.id}`, async (waited) => (waited ? await deliveredWhileWaiting(draft, artifact, "drive") : null) ?? deliverToDriveNow(draft, artifact, bytes));
  }

  async function deliverToDriveNow(draft: ReportDraft, artifact: ReportPdfArtifact, bytes: Buffer): Promise<ReportPdfArtifact> {
    const delivered = await deliverArtifactToDrive(options.repository, options.pdfDriveDelivery!, draft, artifact, bytes, options.now).catch(() => artifact);
    if (delivered.driveDelivery?.driveUploadStatus === "failed") app.log.warn({ reportId: draft.id, artifactId: artifact.id, driveErrorCode: delivered.driveDelivery.driveErrorCode }, "Google Drive delivery failed; the canonical PDF is unaffected and delivery can be retried.");
    return delivered;
  }

  const generateRequestSchema = z.object({ expectedVersion: z.number().int().positive(), expectedReportMonth: reportMonthSchema.optional(), expectedPeriod: capturedReportPeriodSchema.optional() }).strict();

  /**
   * Canonical PDF, then Drive PDF, then Google Doc, from a report whose captures already passed review or machine
   * validation. Data blockers fail closed before any state change; Drive/Doc failures are recorded, never fatal.
   */
  async function generateFinal(reply: FastifyReply, draft: ReportDraft, expectedVersion: number) {
    let savedStorageKey: string | null = null;
    try {
      if (draft.status !== "ready_for_review" && draft.status !== "approved" && draft.status !== "auto_validated" && draft.status !== "failed") throw new ReportDomainError("ILLEGAL_REPORT_TRANSITION", "PDF generation is available only after capture review or automated validation is complete.");
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      // Fails closed before the report changes state or anything is rendered, uploaded, or written to a Doc: the report's
      // currency and the conversion metric's provider ID must be configured, never inferred.
      const dataBlockers = finalGenerationDataBlockers(draft, (await options.clientReportTargetsRepository.get(draft.client.id)).profile);
      if (dataBlockers.length) return reply.code(409).send({ error: "REPORT_DATA_DEFINITION_INCOMPLETE", message: `Final report generation is blocked: ${dataBlockers.map(({ message }) => message).join(" ")}`, blockers: dataBlockers });
      const mixedMetric = await homeMetricBlocked(reply, draft); if (mixedMetric) return mixedMetric;
      if (!model.cover.ok) return coverBlocked(reply, model.cover.issues);
      if (model.weekly && !model.weekly.summary.ok) return weeklySummaryBlocked(reply, model.weekly.summary.issues);
      // A weekly report records the template it is generated with (weekly-v2), so its artifact is always found again.
      const started = applyReportEvent(withCurrentWeeklyTemplate(draft), "START_GENERATION", { now: options.now() });
      // The generation lock: START_GENERATION is a versioned update, so of several simultaneous requests (any process)
      // exactly one owns this generation; the others are told it is in progress, or given its finished result.
      let generating: ReportDraft;
      try { generating = await options.repository.saveWithLifecycleEvent(started, expectedVersion, "START_GENERATION"); }
      catch (error) { return await resolveGenerationConflict(reply, draft.id, error); }
      let pdf: Buffer;
      try { const page = pdfPageFor(model); pdf = await (page ? options.pdfRenderer.render(renderReportHtml(model), page) : options.pdfRenderer.render(renderReportHtml(model))); }
      catch (renderError) {
        const failed = applyReportEvent(generating, "GENERATION_FAILED", { now: options.now() });
        await options.repository.saveWithLifecycleEvent(failed, generating.version, "GENERATION_FAILED");
        throw renderError instanceof PdfRendererError && renderError.code === "PDF_RENDER_QUEUE_TIMEOUT" ? renderError : new PdfRendererError("PDF rendering failed.");
      }
      const artifactId = crypto.randomUUID();
      const asset = await options.pdfArtifactStorage.put(`reports/${draft.id}/artifacts/${artifactId}.pdf`, pdf);
      savedStorageKey = asset.storageKey;
      const artifact = reportPdfArtifactSchema.parse({ id: artifactId, reportId: draft.id, storageKey: asset.storageKey, mimeType: "application/pdf", byteSize: asset.byteSize, sha256: asset.sha256, sourceFingerprint: model.sourceFingerprint, templateVersion: model.templateVersion, generatedAt: options.now().toISOString() });
      const generated = applyReportEvent(generating, "GENERATION_SUCCEEDED", { now: options.now() });
      const stored = await options.repository.saveGeneratedArtifact(generated, generating.version, artifact);
      savedStorageKey = null;
      // The canonical PDF is now persisted; nothing after this point may remove it.
      const delivered = await deliverToDrive(stored, artifact, pdf);
      return { report: stored, artifact: await syncGoogleDoc(stored, delivered, model) };
    } catch (error) {
      if (savedStorageKey) await options.pdfArtifactStorage.delete(savedStorageKey).catch(() => undefined);
      return sendError(reply, error);
    }
  }

  /**
   * A request that lost the generation race (its expected version moved on): another request is generating this report
   * right now (REPORT_GENERATION_IN_PROGRESS, retry later), or already finished it with the same captures (its result
   * is returned; nothing is rendered or uploaded twice). Any other change is an ordinary version conflict.
   */
  async function resolveGenerationConflict(reply: FastifyReply, reportId: string, error: unknown) {
    if (!(error instanceof ReportPersistenceError) || error.code !== "REPORT_VERSION_CONFLICT") throw error;
    const current = await options.repository.getById(reportId);
    if (current?.status === "generating" || (current?.status === "auto_validated" && Date.parse(current.updatedAt) > options.now().getTime() - 120_000)) return generationInProgress(reply, current);
    if (current?.status === "generated") {
      const artifact = await currentArtifactFor(current);
      if (artifact) return { report: current, artifact, idempotentReplay: true };
    }
    throw error;
  }
  function generationInProgress(reply: FastifyReply, current: ReportDraft) {
    return reply.code(409).send({ error: "REPORT_GENERATION_IN_PROGRESS", message: "This report is already being generated (possibly by a teammate). It will be ready shortly; nothing was started twice.", reportId: current.id, currentVersion: current.version, retryable: true });
  }
  /**
   * A generation whose process died leaves the report "generating" forever. Once it is older than the stale limit, the
   * next request records GENERATION_FAILED (versioned, so only one request does it) and the report can be retried.
   * Returns the report as it now is.
   */
  async function recoverStaleGeneration(draft: ReportDraft): Promise<ReportDraft> {
    if (draft.status !== "generating") return draft;
    const staleAfter = options.generationStaleAfterMs ?? 10 * 60_000;
    if (options.now().getTime() - Date.parse(draft.updatedAt) < staleAfter) return draft;
    try {
      const failed = applyReportEvent(draft, "GENERATION_FAILED", { now: options.now() });
      const recovered = await options.repository.saveWithLifecycleEvent(failed, draft.version, "GENERATION_FAILED");
      app.log.warn({ reportId: draft.id, clientId: draft.client.id, staleSince: draft.updatedAt, operation: "generation.stale_recovered" }, "A stale generation was marked failed so the report can be retried.");
      return recovered;
    } catch (error) {
      if (error instanceof ReportPersistenceError && error.code === "REPORT_VERSION_CONFLICT") return (await options.repository.getById(draft.id)) ?? draft;
      throw error;
    }
  }

  app.post<{ Params: { id: string } }>("/report-drafts/:id/generate", async (request, reply) => {
    try {
      const body = generateRequestSchema.parse(request.body);
      const found = await options.repository.getById(request.params.id);
      if (!found) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      if (found.status === "generating") {
        const recovered = await recoverStaleGeneration(found);
        if (recovered.status === "generating") return generationInProgress(reply, recovered);
      }
      ensureExpectedVersion(found.version, body.expectedVersion);
      const draft = await recoverStaleGeneration(found);
      // Fails closed before rendering, Drive or the Doc are touched when any month reference disagrees.
      assertReportPeriodConsistent(draft, { reportMonth: body.expectedReportMonth, period: body.expectedPeriod });
      await ensureClientSetupReady(draft.client.id);
      return await generateFinal(reply, draft, draft.version);
    } catch (error) { return sendError(reply, error); }
  });

  /**
   * Automatic capture → final report with no human approval step. Re-verifies every automatic capture's stored bytes
   * (SHA-256, size, PNG dimensions), records machine validation (never `approved`), requires the whole report to
   * validate (all required captures present, correct client, month, period and source proof, no duplicates) and the
   * data definition to be complete, then runs the normal generation. Nothing changes when any check fails.
   */
  app.post<{ Params: { id: string } }>("/report-drafts/:id/auto-generate", async (request, reply) => {
    try {
      const body = generateRequestSchema.parse(request.body);
      const found = await options.repository.getById(request.params.id);
      if (!found) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      // Another request (a teammate, a double click, a retry after a timeout) is generating this report right now.
      if (found.status === "generating" && found.version !== body.expectedVersion) {
        const recovered = await recoverStaleGeneration(found);
        if (recovered.status === "generating") return generationInProgress(reply, recovered);
      }
      // Our own retry after a lost response: the same captures were already generated; return that result.
      if (found.status === "generated" && found.version !== body.expectedVersion) {
        const current = await currentArtifactFor(found);
        if (current) return { report: found, artifact: current, idempotentReplay: true };
      }
      ensureExpectedVersion(found.version, body.expectedVersion);
      let draft = await recoverStaleGeneration(found);
      assertReportPeriodConsistent(draft, { reportMonth: body.expectedReportMonth, period: body.expectedPeriod });
      await ensureClientSetupReady(draft.client.id);
      if (draft.status === "generating") return generationInProgress(reply, draft);
      if (draft.status === "ready_for_review" || draft.status === "approved") return await generateFinal(reply, draft, draft.version);
      if (draft.status === "generated") {
        // Same captures already generated: return the existing artifact; never render, upload or write a Doc twice.
        const current = await currentArtifactFor(draft);
        if (current) return { report: draft, artifact: current };
      }
      const dataBlockers = finalGenerationDataBlockers(draft, (await options.clientReportTargetsRepository.get(draft.client.id)).profile);
      if (dataBlockers.length) return reply.code(409).send({ error: "REPORT_DATA_DEFINITION_INCOMPLETE", message: `Final report generation is blocked: ${dataBlockers.map(({ message }) => message).join(" ")}`, blockers: dataBlockers });
      const mixedMetric = await homeMetricBlocked(reply, draft); if (mixedMetric) return mixedMetric;
      const verifiedTypes = await verifyAutomaticCaptureBytes(draft);
      const validated = applyAutomatedValidation(draft, verifiedTypes, { now: options.now() });
      // The cover values must be verified before the report changes state; nothing is saved or rendered otherwise.
      const cover = reportCover(validated);
      if (!cover.ok) return coverBlocked(reply, cover.issues);
      if (reportTypeOf(validated) === "weekly" && !isLegacyWeeklyReport(validated)) {
        const summary = weeklySummary(validated);
        if (!summary.ok) return weeklySummaryBlocked(reply, summary.issues);
      }
      try { draft = await options.repository.saveWithLifecycleEvent(validated, draft.version, "AUTO_VALIDATE"); }
      catch (error) { return await resolveGenerationConflict(reply, draft.id, error); }
      return await generateFinal(reply, draft, draft.version);
    } catch (error) { return sendError(reply, error); }
  });

  /**
   * Throws ClientSetupIncompleteError unless the client's setup is READY; returns its configuration when enforced.
   * Uses the same shared validator the extension displays (`clientSetupBlockers`).
   */
  async function ensureClientSetupReady(clientId: string) {
    if (!options.requireClientSetupReady) return null;
    const [targets, all] = await Promise.all([options.clientReportTargetsRepository.get(clientId), options.clientReportTargetsRepository.list()]);
    const blockers = clientSetupBlockers(targets, all);
    if (blockers.length) throw new ClientSetupIncompleteError(clientId, blockers);
    return targets;
  }

  /** The weekly summary cannot be trusted (a missing value or a share that disagrees with the verified dollars): change nothing. */
  function weeklySummaryBlocked(reply: FastifyReply, issues: readonly WeeklySummaryIssue[]) {
    return reply.code(409).send({ error: "REPORT_WEEKLY_SUMMARY_UNVERIFIED", message: `Weekly report generation is blocked until the Weekly Summary is verified: ${issues.map(({ metric, message }) => metric ? `${metric} — ${message}` : message).join(" ")}`, issues });
  }

  /** The front cover cannot be trusted: say exactly which value failed, and change nothing. */
  /**
   * Final generation fails closed unless every Klaviyo Home capture of this report (Executive Summary / Overviews, Top
   * Flows) was taken under the report's own conversion metric. Already-generated artifacts are never re-checked or rewritten.
   */
  async function homeMetricBlocked(reply: FastifyReply, draft: ReportDraft) {
    const included = new Set(reportCaptureTypes(draft));
    const label = (await options.clientReportTargetsRepository.get(draft.client.id)).profile?.conversionMetric?.label ?? null;
    const { issues, metrics } = homeCaptureMetricIssues({ ...draft, screenshots: draft.screenshots.filter(({ type }) => included.has(type)) }, label);
    if (!issues.length && metrics.length <= 1) return null;
    return reply.code(409).send({ error: "HOME_CAPTURE_CONVERSION_METRIC_MISMATCH", message: `Final report generation is blocked: Klaviyo Home captures must all be taken under the report's conversion metric. ${issues.map(({ type, message }) => `${type}: ${message}`).join(" ")}`, issues, metrics });
  }
  function coverBlocked(reply: FastifyReply, issues: readonly CoverIssue[]) {
    return reply.code(409).send({ error: "REPORT_COVER_METRICS_UNVERIFIED", message: `Final report generation is blocked until the cover values are verified: ${issues.map(({ metric, message }) => metric ? `${metric} — ${message}` : message).join(" ")}`, issues });
  }

  async function currentArtifactFor(draft: ReportDraft): Promise<ReportPdfArtifact | null> {
    try {
      const model = await buildReportDocumentModel(draft, options.screenshotStorage, options.now());
      return await options.repository.getArtifactForFingerprint(draft.id, model.sourceFingerprint);
    } catch { return null; }
  }

  /** Re-reads every enabled automatic capture's stored PNG; any mismatch fails closed with the section named. */
  async function verifyAutomaticCaptureBytes(draft: ReportDraft): Promise<ScreenshotType[]> {
    const automatic = reportTypeOf(draft) === "weekly" && !isLegacyWeeklyReport(draft)
      ? new Set(reportCaptureTypes(draft))
      : new Set(REPORT_CAPTURE_SPEC_V1.filter((spec) => spec.automationStatus === "auto" && spec.screenshotType && draft.sections[spec.key] !== undefined && draft.sections[spec.key] !== "disabled").map((spec) => spec.screenshotType as ScreenshotType));
    const verified: ScreenshotType[] = [];
    for (const type of automatic) {
      const shot = draft.screenshots.find((candidate) => candidate.type === type);
      if (!shot) throw new ReportDomainError("REQUIRED_SCREENSHOT_MISSING", `Automatic capture ${type} is missing; nothing was generated.`);
      if (shot.approved) continue;
      if (shot.captureOrigin !== "live_acceptance_import" || !shot.storageKey || !shot.sha256 || !shot.byteSize || !shot.periodConfirmed || !shot.sourceProof || (reportTypeOf(draft) !== "weekly" && draft.sections[screenshotSectionMapping[type]] === "disabled")) {
        throw new ReportDomainError("REPORT_VALIDATION_FAILED", `Automatic capture ${type} has no verified saved evidence; nothing was generated.`);
      }
      const stored = await options.screenshotStorage.get(shot.storageKey);
      const bytes = stored?.bytes;
      const dimensions = bytes ? (() => { try { return inspectPng(bytes); } catch { return null; } })() : null;
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== shot.sha256 || bytes.length !== shot.byteSize || !dimensions || dimensions.width !== shot.width || dimensions.height !== shot.height) {
        throw new ReportDomainError("REQUIRED_SCREENSHOT_ASSET_MISSING", `Automatic capture ${type} failed stored-byte verification (hash, size or dimensions); nothing was generated.`);
      }
      verified.push(type);
    }
    return verified;
  }

  /**
   * Weekly-v2 only: sets or clears the optional Next week's Plan before the weekly report is generated. Empty text
   * clears it; an empty plan never blocks generation. The account manager's text is stored as entered (trimmed).
   */
  const weeklyPlanRequestSchema = z.object({ expectedVersion: z.number().int().positive(), nextWeekPlan: z.string().max(WEEKLY_NEXT_WEEK_PLAN_MAX_LENGTH + 1_000).nullable() }).strict();
  app.put<{ Params: { id: string } }>("/report-drafts/:id/weekly-plan", async (request, reply) => {
    try {
      const body = weeklyPlanRequestSchema.parse(request.body);
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      ensureExpectedVersion(draft.version, body.expectedVersion);
      const updated = setWeeklyNextWeekPlan(draft, body.nextWeekPlan, { now: options.now() });
      if (updated === draft) return draft;
      return await options.repository.save(updated, draft.version);
    } catch (error) {
      if (error instanceof ReportDomainError && error.code === "WEEKLY_CONTENT_INVALID") return reply.code(409).send({ error: error.code, message: error.message });
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/report-drafts/:id/events", async (request, reply) => {
    try {
      const draft = await options.repository.getById(request.params.id);
      if (!draft) return reply.code(404).send({ error: "REPORT_NOT_FOUND" });
      const { event, expectedVersion } = eventRequestSchema.parse(request.body);
      if (["START_GENERATION", "GENERATION_SUCCEEDED", "GENERATION_FAILED", "APPROVE"].includes(event)) {
        return reply.code(400).send({ error: "GENERATION_EVENT_MANAGED", message: "PDF generation lifecycle events are managed by the PDF generation endpoint." });
      }
      ensureExpectedVersion(draft.version, expectedVersion);
      if ((event === "SUBMIT_FOR_REVIEW" || event === "MIGRATE_LEGACY_GENERATED_CAPTURE_REVIEW") && draft.status === "ready_for_review") return draft;
      const updated = applyReportEvent(draft, event as ReportEvent, { now: options.now() });
      return await options.repository.saveWithLifecycleEvent(updated, expectedVersion, event as ReportEvent);
    } catch (error) { return sendError(reply, error); }
  });
};

async function verifyListingScopeTarget(type: ReturnType<typeof parseScreenshotType>, clientId: string, proof: z.infer<typeof captureProofHeaderSchema>, repository: ClientReportTargetsRepository): Promise<void> {
  if (type !== "signup_form" && type !== "welcome_flow") return;
  const targets = await repository.get(clientId);
  const valid = type === "signup_form"
    ? targets.signupForms?.mode === "all" && proof.listingScope === "all_forms" && proof.configuredEntities.length === 0
    : targets.welcomeFlowListing?.mode === "email_welcome_flows" && proof.listingScope === "email_welcome_flows"
      && proof.configuredEntities.length === targets.welcomeFlowListing.flows.length
      && targets.welcomeFlowListing.flows.every((target) => proof.configuredEntities.some((entity) => entity.id === target.id && entity.name === target.name && entity.channel === "email"));
  if (!valid) throw new ReportDomainError("REPORT_VALIDATION_FAILED", "Listing screenshot scope does not match the saved client targets.");
}

/** Drive archive PDFs and Google Docs recorded on these artifacts; deletion never removes them. */
function retainedDriveFiles(artifacts: readonly ReportPdfArtifact[]): number {
  return artifacts.reduce((count, artifact) => count + (artifact.driveDelivery?.driveFileId ? 1 : 0) + (artifact.googleDoc?.googleDocId ? 1 : 0), 0);
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof ClientSetupIncompleteError) return reply.code(409).send({ error: error.code, message: error.message, clientId: error.clientId, blockers: error.blockers });
  if (error instanceof ZodError) return reply.code(400).send({ error: "INVALID_REQUEST", issues: error.issues });
  if (error instanceof ScreenshotStorageError) {
    const status = error.code === "SCREENSHOT_TOO_LARGE" ? 413
      : error.code === "SCREENSHOT_NOT_FOUND" ? 404
        : error.code === "STORAGE_ERROR" ? 500 : 400;
    const message = error.code === "STORAGE_ERROR" ? "Screenshot storage is unavailable." : error.message;
    return reply.code(status).send({ error: error.code, message });
  }
  if (error instanceof PdfArtifactStorageError) {
    const status = error.code === "PDF_ARTIFACT_NOT_FOUND" ? 404 : error.code === "PDF_ARTIFACT_INVALID" ? 400 : 500;
    return reply.code(status).send({ error: error.code, message: status === 500 ? "PDF artifact storage is unavailable." : error.message });
  }
  if (error instanceof ReportMonthMismatchError) return reply.code(409).send({ error: error.code, message: error.message, mismatches: error.mismatches });
  if (error instanceof ReportDocumentError) return reply.code(error.code === "REPORT_TEMPLATE_RETIRED" ? 409 : 400).send({ error: error.code, message: error.message });
  if (error instanceof PdfRendererError) {
    if (error.code === "PDF_RENDER_QUEUE_TIMEOUT") return reply.code(503).send({ error: "PDF_RENDER_BUSY", message: error.message, retryable: true });
    return reply.code(500).send({ error: "PDF_GENERATION_FAILED", message: "PDF generation failed. Please retry." });
  }
  if (error instanceof ReportDomainError) {
    return reply.code(400).send({ error: error.code, message: error.message, validation: error.validation });
  }
  if (error instanceof ReportPersistenceError) {
    const status = error.code === "REPORT_NOT_FOUND" || error.code === "CLIENT_NOT_FOUND" ? 404
      : error.code === "REPORT_VERSION_CONFLICT" || error.code === "REPORT_DRAFT_ALREADY_EXISTS" || error.code === "REPORT_DELETE_BLOCKED_GENERATING" ? 409 : 500;
    const payload = status === 500
      ? { error: error.code, message: error.code === "DATABASE_UNAVAILABLE" ? "Report storage is unavailable."
        : error.code === "REPORT_DELETE_FAILED" ? "Report could not be deleted." : "Stored report data could not be processed." }
      : { error: error.code, message: error.message, ...error.details };
    return reply.code(status).send(payload);
  }
  throw error;
}

async function requirePreviewableDraft(repository: ReportDraftRepository, id: string) {
  const draft = await repository.getById(id);
  if (!draft) throw new ReportPersistenceError("REPORT_NOT_FOUND", "Report draft was not found.");
  if (draft.status !== "ready_for_review" && draft.status !== "generated" && draft.status !== "auto_validated") throw new ReportDomainError("ILLEGAL_REPORT_TRANSITION", "Report preview is available after capture review is complete.");
  return draft;
}

function parseScreenshotType(value: string) {
  const parsed = screenshotTypeSchema.safeParse(value);
  if (!parsed.success) throw new ScreenshotStorageError("INVALID_SCREENSHOT_TYPE", "Screenshot type is not recognized.");
  return parsed.data;
}

function normalizeSourceUrl(value: string | undefined): string | null {
  if (!value) return null;
  const source = new URL(value);
  source.search = "";
  source.hash = "";
  return source.toString();
}

function ensureExpectedVersion(currentVersion: number, expectedVersion: number): void {
  if (currentVersion !== expectedVersion) {
    throw new ReportPersistenceError(
      "REPORT_VERSION_CONFLICT", "Report draft has changed since it was read.",
      { expectedVersion, currentVersion },
    );
  }
}

/** The canonical client profile is the only source of a report's client identity, timezone, and currency. */
async function resolveReportClient(requested: z.infer<typeof clientRequestSchema>, targets: ClientReportTargetsRepository) {
  const profile = (await targets.get(requested.id)).profile;
  if (profile && !profile.timezone) {
    return { ok: false as const, status: 400, error: "CLIENT_CONFIGURATION_REQUIRED", message: `Finish ${profile.name}'s client setup (timezone) before creating reports.` };
  }
  if (profile?.timezone) {
    if ((requested.name !== undefined && requested.name !== profile.name) || (requested.timezone !== undefined && requested.timezone !== profile.timezone)) {
      return { ok: false as const, status: 409, error: "CLIENT_CONFIGURATION_MISMATCH", message: `This client is configured as ${profile.name} (${profile.timezone}); a report cannot use different client details.` };
    }
    return { ok: true as const, value: { id: requested.id, name: profile.name, timezone: profile.timezone, currency: profile.currency } };
  }
  if (!requested.name || !requested.timezone) {
    return { ok: false as const, status: 400, error: "CLIENT_CONFIGURATION_REQUIRED", message: "Save the client's name and timezone once before creating reports." };
  }
  return { ok: true as const, value: { id: requested.id, name: requested.name, timezone: requested.timezone, currency: null } };
}

function ensureCaptureSourceAccepted(validation: ReturnType<typeof validateReportDraft>): void {
  const blockingCodes = new Set([
    "DUPLICATE_SCREENSHOT_SOURCE",
    "SCREENSHOT_SOURCE_PROOF_MISSING",
    "SCREENSHOT_SOURCE_IDENTITY_MISMATCH",
    "SCREENSHOT_SOURCE_PERIOD_MISMATCH",
  ]);
  if (validation.errors.some(({ code }) => blockingCodes.has(code))) {
    throw new ReportDomainError("REPORT_VALIDATION_FAILED", "Screenshot capture does not satisfy the capture correctness specification.", validation);
  }
}
