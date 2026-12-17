import { buildApp } from "./app.js";
import { createConfiguredClientDeletionRepository, createConfiguredClientReportTargetsRepository, createConfiguredRepository } from "./db/configured-repository.js";
import { createConfiguredScreenshotStorage } from "./storage/configured-storage.js";
import { createConfiguredPdfArtifactStorage } from "./storage/configured-pdf-artifact-storage.js";
import { BoundedPdfRenderer, PlaywrightPdfRenderer } from "./reports/pdf-renderer.js";
import { positiveIntegerSetting } from "./concurrency.js";
import { createConfiguredPdfDriveDelivery } from "./delivery/google-drive-delivery.js";
import { isLoopbackHost, loadLocalEnvironment, resolveServerPort } from "./server-config.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Local development reads the repository .env; variables already set in the environment always take precedence.
loadLocalEnvironment(resolve(repositoryRoot, ".env"));
const port = resolveServerPort(process.env.PORT);
const host = process.env.HOST ?? "127.0.0.1";

try {
  const repository = createConfiguredRepository(process.env);
  const clientReportTargetsRepository = createConfiguredClientReportTargetsRepository(process.env);
  const clientDeletionRepository = createConfiguredClientDeletionRepository(process.env, repository, clientReportTargetsRepository);
  const screenshotStorage = createConfiguredScreenshotStorage(process.env);
  const pdfArtifactStorage = createConfiguredPdfArtifactStorage(process.env);
  const allowedOrigins = [process.env.EXTENSION_ORIGIN, ...(process.env.EXTENSION_ORIGINS ?? "").split(",")].map((origin) => origin?.trim() ?? "").filter((origin) => origin && origin !== "*");
  const extensionOriginPolicy = process.env.EXTENSION_ORIGIN_POLICY === "allow-list" ? "allow-list" as const : "any-extension" as const;
  if (extensionOriginPolicy === "allow-list" && !allowedOrigins.length) throw new Error("EXTENSION_ORIGIN_POLICY=allow-list requires EXTENSION_ORIGINS.");
  if (extensionOriginPolicy === "any-extension") console.warn(JSON.stringify({ level: "warn", msg: "CORS accepts any chrome-extension:// origin. Set EXTENSION_ORIGIN_POLICY=allow-list with EXTENSION_ORIGINS for production." }));
  // Each render holds one Chromium page; this bounds memory regardless of how many teammates press Generate at once.
  const pdfRenderer = new BoundedPdfRenderer(
    new PlaywrightPdfRenderer({ ...(process.env.REPORT_PDF_BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.REPORT_PDF_BROWSER_EXECUTABLE_PATH } : {}), timeoutMs: positiveIntegerSetting(process.env, "PDF_RENDER_TIMEOUT_MS", 30_000) }),
    positiveIntegerSetting(process.env, "PDF_RENDER_CONCURRENCY", 2),
    positiveIntegerSetting(process.env, "PDF_RENDER_QUEUE_TIMEOUT_MS", 120_000),
  );
  const pdfDriveDelivery = createConfiguredPdfDriveDelivery(process.env, resolve(repositoryRoot, ".env"));
  await buildApp({ logger: true, repository, clientReportTargetsRepository, clientDeletionRepository, screenshotStorage, pdfArtifactStorage, pdfRenderer, pdfDriveDelivery, googleDocSync: pdfDriveDelivery, allowedOrigins, extensionOriginPolicy, generationStaleAfterMs: positiveIntegerSetting(process.env, "REPORT_GENERATION_STALE_MS", 10 * 60_000), enableLocalDevelopmentImports: process.env.NODE_ENV !== "production" && isLoopbackHost(host), localImportRequiresPersistentStorage: Boolean(process.env.DATABASE_URL) && process.env.REPORT_STORAGE_MODE !== "memory", repositoryRoot }).listen({ port, host });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
