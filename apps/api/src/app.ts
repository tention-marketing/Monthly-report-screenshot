import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository, type ClientDeletionRepository, type ClientReportTargetsRepository, type ReportDraftRepository } from "@tention/report-domain";
import { inMemoryClientDeletion } from "./db/configured-repository.js";
import { clientReportTargetRoutes } from "./routes/client-report-targets.js";
import { healthRoutes } from "./routes/health.js";
import { reportDraftRoutes } from "./routes/report-drafts.js";
import { localDevelopmentRoutes } from "./routes/local-development.js";
import { InMemoryScreenshotStorage, MAX_SCREENSHOT_BYTE_SIZE, type ScreenshotStorage } from "./storage/screenshot-storage.js";
import { InMemoryPdfArtifactStorage, type PdfArtifactStorage } from "./storage/pdf-artifact-storage.js";
import { PlaywrightPdfRenderer, type PdfRenderer } from "./reports/pdf-renderer.js";
import type { PdfDriveDelivery, ReportGoogleDocSync } from "./delivery/google-drive-delivery.js";

export interface AppOptions {
  logger?: boolean;
  repository?: ReportDraftRepository;
  clientReportTargetsRepository?: ClientReportTargetsRepository;
  /** Atomic Delete Client; defaults to the in-memory one when both repositories are in memory, otherwise unavailable. */
  clientDeletionRepository?: ClientDeletionRepository | null;
  now?: () => Date;
  allowedOrigins?: readonly string[];
  /**
   * "any-extension" (default, backward compatible): any chrome-extension:// origin plus allowedOrigins.
   * "allow-list": only allowedOrigins (the Tention extension IDs of every teammate's install). Never "*".
   */
  extensionOriginPolicy?: "any-extension" | "allow-list";
  /** See RouteOptions.generationStaleAfterMs. */
  generationStaleAfterMs?: number;
  screenshotStorage?: ScreenshotStorage;
  pdfArtifactStorage?: PdfArtifactStorage;
  pdfRenderer?: PdfRenderer;
  /** Optional Google Drive archive copy of each generated PDF; absent means Drive delivery is not configured. */
  pdfDriveDelivery?: PdfDriveDelivery | null;
  /** Optional editable Google Doc copy of each generated report; absent means it is not configured. */
  googleDocSync?: ReportGoogleDocSync | null;
  enableLocalDevelopmentImports?: boolean;
  localImportRequiresPersistentStorage?: boolean;
  repositoryRoot?: string;
  /**
   * Reports, final PDFs, Drive and Doc delivery require a READY client setup. Defaults to true; only test fixtures that
   * exercise pre-onboarding report behaviour pass false.
   */
  requireClientSetupReady?: boolean;
}

export function buildApp(options: AppOptions = {}) {
  const clientReportTargetsRepository = options.clientReportTargetsRepository ?? new InMemoryClientReportTargetsRepository();
  const repository = options.repository ?? new InMemoryReportDraftRepository();
  const screenshotStorage = options.screenshotStorage ?? new InMemoryScreenshotStorage();
  const pdfArtifactStorage = options.pdfArtifactStorage ?? new InMemoryPdfArtifactStorage();
  const pdfRenderer = options.pdfRenderer ?? new PlaywrightPdfRenderer(process.env.REPORT_PDF_BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.REPORT_PDF_BROWSER_EXECUTABLE_PATH } : {});
  const app = Fastify({
    // Secrets never reach the logs: credentials and cookies are redacted even if a client sends them.
    logger: options.logger ? { redact: { paths: ["req.headers.authorization", "req.headers.cookie", "req.headers[\"x-api-key\"]", "res.headers[\"set-cookie\"]"], censor: "[redacted]" } } : false,
    bodyLimit: MAX_SCREENSHOT_BYTE_SIZE,
    // A caller-supplied x-request-id (the extension's run correlation) is kept when well-formed; otherwise one is made.
    requestIdHeader: "x-request-id",
    genReqId: () => randomUUID(),
  });
  app.addHook("onRequest", async (request, reply) => {
    if (!/^[A-Za-z0-9._:-]{1,100}$/.test(request.id)) request.id = randomUUID();
    reply.header("x-request-id", request.id);
  });
  // One structured line per API call: who/what/how long/result. Ids only; never bodies, headers, tokens or cookies.
  app.addHook("onResponse", async (request, reply) => {
    if (!options.logger) return;
    const params = (request.params ?? {}) as Record<string, string | undefined>;
    const headers = request.headers;
    request.log.info({
      requestId: request.id,
      runId: typeof headers["x-automatic-run-id"] === "string" ? headers["x-automatic-run-id"].slice(0, 100) : undefined,
      operation: `${request.method} ${request.routeOptions.url ?? "unmatched"}`,
      reportId: params.id ?? params.reportId,
      clientId: params.clientId ?? (typeof headers["x-client-id"] === "string" ? headers["x-client-id"].slice(0, 100) : undefined),
      reportType: typeof headers["x-report-type"] === "string" ? headers["x-report-type"].slice(0, 20) : undefined,
      expectedVersion: typeof headers["x-expected-version"] === "string" ? headers["x-expected-version"].slice(0, 20) : undefined,
      statusCode: reply.statusCode,
      result: reply.statusCode < 400 ? "ok" : reply.statusCode === 409 ? "conflict" : reply.statusCode < 500 ? "rejected" : "error",
      durationMs: Math.round(reply.elapsedTime),
    }, "api call");
  });
  app.addContentTypeParser("image/png", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, _request, reply) => {
    if (isBodyTooLargeError(error)) {
      return reply.code(413).send({ error: "SCREENSHOT_TOO_LARGE", message: "Screenshot image exceeds the 10 MB limit." });
    }
    if (isUnsupportedImageContentType(error)) {
      return reply.code(400).send({ error: "INVALID_SCREENSHOT_CONTENT", message: "Screenshot upload must use image/png." });
    }
    return reply.send(error);
  });
  const configuredOrigins = new Set(options.allowedOrigins ?? []);
  app.register(cors, {
    origin(origin, callback) {
      // No Origin header = not a browser cross-origin request (CORS does not apply). Credentials are never allowed.
      const anyExtension = (options.extensionOriginPolicy ?? "any-extension") === "any-extension";
      const allowed = origin === undefined || configuredOrigins.has(origin) || (anyExtension && origin.startsWith("chrome-extension://"));
      callback(null, allowed);
    },
  });
  app.get("/health", async () => ({ ok: true as const }));
  app.register(healthRoutes, { prefix: "/api/v1" });
  app.register(reportDraftRoutes, {
    prefix: "/api/v1",
    repository,
    clientReportTargetsRepository,
    clientDeletionRepository: options.clientDeletionRepository === undefined ? inMemoryClientDeletion(repository, clientReportTargetsRepository) : options.clientDeletionRepository,
    screenshotStorage,
    pdfArtifactStorage,
    pdfRenderer,
    pdfDriveDelivery: options.pdfDriveDelivery ?? null,
    googleDocSync: options.googleDocSync ?? null,
    now: options.now ?? (() => new Date()),
    requireClientSetupReady: options.requireClientSetupReady ?? true,
    ...(options.generationStaleAfterMs ? { generationStaleAfterMs: options.generationStaleAfterMs } : {}),
  });
  app.register(clientReportTargetRoutes, {
    prefix: "/api/v1",
    repository: clientReportTargetsRepository,
    now: options.now ?? (() => new Date()),
  });
  if (options.enableLocalDevelopmentImports) {
    app.register(localDevelopmentRoutes, {
      prefix: "/api/v1/dev", repository,
      targetsRepository: clientReportTargetsRepository,
      screenshotStorage,
      persistentStorage: options.localImportRequiresPersistentStorage ?? false,
      pdfRenderer,
      pdfArtifactStorage,
      repositoryRoot: options.repositoryRoot ?? process.cwd(), now: options.now ?? (() => new Date()),
    });
  }
  return app;
}

function isBodyTooLargeError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "FST_ERR_CTP_BODY_TOO_LARGE";
}
function isUnsupportedImageContentType(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE";
}
