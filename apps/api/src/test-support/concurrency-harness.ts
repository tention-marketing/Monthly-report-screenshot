import { vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { crc32, deflateSync } from "node:zlib";
import {
  InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository,
  type ClientDeletionRepository, type ClientReportTargetsRepository, type ReportDraftRepository,
} from "@tention/report-domain";
import { createScreenshotSourceProof as baseProof, isHomeCaptureType, type ReportDraft, type ScreenshotType } from "@tention/report-schema";
import { buildApp } from "../app.js";
import { InMemoryScreenshotStorage } from "../storage/screenshot-storage.js";
import { InMemoryPdfArtifactStorage } from "../storage/pdf-artifact-storage.js";
import { BoundedPdfRenderer, type PdfRenderer } from "../reports/pdf-renderer.js";
import { GoogleDrivePdfDelivery } from "../delivery/google-drive-delivery.js";
import { runMigrations } from "../db/migrate.js";
import { PostgresReportDraftRepository } from "../db/postgres-report-draft-repository.js";
import { PostgresClientReportTargetsRepository } from "../db/postgres-client-report-targets-repository.js";
import { PostgresClientDeletionRepository } from "../db/postgres-client-deletion-repository.js";
import { SUMMARY_EVIDENCE } from "./business-performance.js";
import { FakeDrive, ROOT } from "./fake-drive.js";

// A verified Klaviyo Home capture records the Conversion metric Home showed; these fixtures' clients use Placed Order.
const createScreenshotSourceProof = (...args: Parameters<typeof baseProof>) => { const proof = baseProof(...args); return isHomeCaptureType(args[0]) ? { ...proof, conversionMetric: { label: "Placed Order" } } : proof; };

/**
 * Multi-user harness: the real API (routes, repositories, generation lock, Drive/Doc delivery code) over either the
 * in-memory repository or a real PostgreSQL database, with a fake Google Drive and a fake renderer that measures its own
 * concurrency. Each "virtual user" is an independent sequence of HTTP calls, as each teammate's extension makes them.
 */
export const NOW = new Date("2026-11-11T12:00:00Z");
export const RENDERED_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
export const FIVE_SECTIONS = { executive_summary: "required", top_flows: "required", month_comparison: "required", deliverability: "required", email_subscriber_growth: "required" } as const;
export const FIVE_TYPES: ScreenshotType[] = ["overview", "top_flows", "month_comparison", "deliverability", "email_subscriber_growth"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A valid 1×1 PNG; every seed gives different bytes. */
export function png(seed: number): Buffer {
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([length, body, crc]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 2;
  const pixel = Buffer.from([0, seed & 255, (seed >> 8) & 255, (seed >> 16) & 255]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixel)), chunk("IEND", Buffer.alloc(0))]);
}

/** Fake renderer: takes `delayMs`, counts renders and records the highest number running at once. */
export class MeteredRenderer implements PdfRenderer {
  renders = 0; active = 0; peak = 0;
  constructor(private readonly delayMs = 25) {}
  async render(): Promise<Buffer> {
    this.renders += 1; this.active += 1; this.peak = Math.max(this.peak, this.active);
    try { await new Promise((resolve) => setTimeout(resolve, this.delayMs)); return RENDERED_PDF; }
    finally { this.active -= 1; }
  }
  async close(): Promise<void> {}
}

export interface HarnessStore {
  repository: ReportDraftRepository; targets: ClientReportTargetsRepository; deletion: ClientDeletionRepository | null;
  /** Live pool numbers (PostgreSQL only). */
  poolStats?: () => { total: number; idle: number; waiting: number };
  reset(): Promise<void>; close(): Promise<void>;
}

export function memoryStore(): HarnessStore {
  const store: HarnessStore = {
    repository: new InMemoryReportDraftRepository(), targets: new InMemoryClientReportTargetsRepository(), deletion: null,
    async reset() { store.repository = new InMemoryReportDraftRepository(); store.targets = new InMemoryClientReportTargetsRepository(); },
    async close() {},
  };
  return store;
}

const testUrl = process.env.TEST_DATABASE_URL;
export const postgresAvailable = (() => {
  if (!testUrl) return false;
  try { return new URL(testUrl).pathname.toLowerCase().includes("test"); } catch { return false; }
})();

/**
 * Real PostgreSQL, in its own schema so it never races the other integration suites over the same tables. The pool is
 * bounded like production (PG_POOL_MAX, default 10).
 */
export async function postgresStore(schema: string, poolMax = 10): Promise<HarnessStore> {
  const admin = new Pool({ connectionString: testUrl });
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const url = new URL(testUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.toString(), max: poolMax, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000 });
  await runMigrations(pool);
  const store: HarnessStore = {
    repository: new PostgresReportDraftRepository(pool), targets: new PostgresClientReportTargetsRepository(pool), deletion: new PostgresClientDeletionRepository(pool),
    poolStats: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    async reset() { await pool.query("TRUNCATE report_pdf_artifacts, report_lifecycle_events, client_report_targets, report_drafts"); },
    async close() { await pool.end(); const cleanup = new Pool({ connectionString: testUrl }); await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await cleanup.end(); },
  };
  return store;
}

export interface Harness {
  app: FastifyInstance; drive: FakeDrive; renderer: MeteredRenderer; bounded: BoundedPdfRenderer; delivery: GoogleDrivePdfDelivery;
  screenshots: InMemoryScreenshotStorage; pdfs: InMemoryPdfArtifactStorage; store: HarnessStore;
}

export function buildHarness(store: HarnessStore, options: { renderConcurrency?: number; renderDelayMs?: number; renderQueueTimeoutMs?: number; now?: Date; sharedWith?: Harness } = {}): Harness {
  // Another API process over the same database also shares the file storage and Google Drive.
  const drive = options.sharedWith?.drive ?? new FakeDrive();
  const delivery = new GoogleDrivePdfDelivery({ clientId: "c", clientSecret: "s", refreshToken: "r", rootFolderId: ROOT }, drive.fetch as unknown as typeof fetch, drive.now, { sleep: async () => undefined, random: () => 0.5 });
  const renderer = new MeteredRenderer(options.renderDelayMs ?? 25);
  const bounded = new BoundedPdfRenderer(renderer, options.renderConcurrency ?? 2, options.renderQueueTimeoutMs ?? 60_000);
  const screenshots = options.sharedWith?.screenshots ?? new InMemoryScreenshotStorage();
  const pdfs = options.sharedWith?.pdfs ?? new InMemoryPdfArtifactStorage();
  const app = buildApp({
    now: () => new Date(options.now ?? NOW), repository: store.repository, clientReportTargetsRepository: store.targets,
    ...(store.deletion ? { clientDeletionRepository: store.deletion } : {}),
    screenshotStorage: screenshots, pdfArtifactStorage: pdfs, pdfRenderer: bounded, pdfDriveDelivery: delivery, googleDocSync: delivery,
  });
  return { app, drive, renderer, bounded, delivery, screenshots, pdfs, store };
}

/** Client ids are derived from names by the API; index-numbered names never collide. */
export const clientName = (index: number) => `Harness Client ${String(index).padStart(3, "0")}`;
export const clientId = (index: number) => `harness-client-${String(index).padStart(3, "0")}`;
const dashboard = (index: number) => `https://www.klaviyo.com/analytics/dashboards/01HC${String(index).padStart(4, "0")}`;

/** Onboards one client to READY through the API, as a teammate does. */
export async function onboardClient(app: FastifyInstance, index: number): Promise<string> {
  const created = await app.inject({ method: "POST", url: "/api/v1/clients", payload: { name: clientName(index) } });
  if (created.statusCode !== 201) throw new Error(`client ${index}: ${created.statusCode} ${created.body}`);
  const id = clientId(index);
  const { clientId: _id, createdAt: _c, updatedAt: _u, ...current } = (await app.inject({ method: "GET", url: `/api/v1/clients/${id}/report-targets` })).json();
  const saved = await app.inject({ method: "PUT", url: `/api/v1/clients/${id}/report-targets`, payload: {
    ...current, profile: { ...current.profile, timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: `HCm${String(index).padStart(4, "0")}` } },
    businessReview: { dashboardUrl: dashboard(index), displayName: "Business Review", accountLabel: clientName(index) },
    sourceUrls: { deliverabilityUrl: "https://www.klaviyo.com/analytics/deliverability/email/score", subscriberGrowthUrl: "https://www.klaviyo.com/people/subscribers" },
  } });
  if (saved.statusCode !== 200) throw new Error(`client ${index} setup: ${saved.statusCode} ${saved.body}`);
  return id;
}

export const createReport = (app: FastifyInstance, client: string, month: number, sections: Record<string, string> = { executive_summary: "required" }) =>
  app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: client }, reportMonth: { year: 2026, month }, sections } });

function lastDay(year: number, month: number) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }
export function proofFor(type: ScreenshotType, report: ReportDraft) {
  const { year, month } = report.reportMonth;
  const mon = MONTHS[month - 1]!;
  const growth = { channel: "email" as const, view: "growth" as const, emailSubscribers: 34_487, newSubscribers: 882, exclusions: 44, changes: { emailSubscribers: null, newSubscribers: null, exclusions: null }, charts: { subscriberGrowthLine: true as const, newSubscribersExclusionsBar: true as const }, visiblePeriodText: `${mon} 1 – ${lastDay(year, month)}, ${year}` };
  return createScreenshotSourceProof(type, report.period, undefined, null, type === "email_subscriber_growth" ? growth : null,
    type === "overview" ? { ...SUMMARY_EVIDENCE, visiblePeriodText: `${mon} 1, ${year} - ${mon} ${lastDay(year, month)}, ${year}` } : null);
}
export function sourceFor(type: ScreenshotType, clientIndex: number): string {
  return type === "month_comparison" ? dashboard(clientIndex)
    : type === "deliverability" ? "https://www.klaviyo.com/analytics/deliverability/email/score"
      : type === "email_subscriber_growth" ? "https://www.klaviyo.com/people/subscribers" : "https://www.klaviyo.com/dashboard";
}

export function uploadCapture(app: FastifyInstance, report: ReportDraft, type: ScreenshotType, clientIndex: number, bytes: Buffer, version = report.version) {
  return app.inject({ method: "PUT", url: `/api/v1/report-drafts/${report.id}/screenshots/${type}/automatic-image`, headers: {
    "content-type": "image/png", "x-expected-version": String(version), "x-period-confirmed": "true",
    "x-capture-proof": JSON.stringify(proofFor(type, report)), "x-source-url": sourceFor(type, clientIndex),
    "x-expected-client-id": report.client.id, "x-expected-report-month": `${report.reportMonth.year}-${String(report.reportMonth.month).padStart(2, "0")}`,
  }, payload: bytes });
}

/**
 * What the extension does on a version conflict during a capture save: re-read the canonical report and save again
 * (bounded). Returns the final response and how many conflicts it met.
 */
export async function uploadWithRefresh(app: FastifyInstance, reportId: string, type: ScreenshotType, clientIndex: number, bytes: Buffer, maxAttempts = 20) {
  let conflicts = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const report = (await app.inject({ method: "GET", url: `/api/v1/report-drafts/${reportId}` })).json() as ReportDraft;
    const response = await uploadCapture(app, report, type, clientIndex, bytes);
    if (response.json().error !== "REPORT_VERSION_CONFLICT") return { response, conflicts };
    conflicts += 1;
  }
  throw new Error(`${type}: still conflicting after ${maxAttempts} attempts`);
}

export const autoGenerate = (app: FastifyInstance, report: ReportDraft, version = report.version) =>
  app.inject({ method: "POST", url: `/api/v1/report-drafts/${report.id}/auto-generate`, payload: { expectedVersion: version, expectedReportMonth: report.reportMonth } });

/** The extension's generate: on REPORT_GENERATION_IN_PROGRESS it waits for the canonical report, then asks for the result. */
export async function generateLikeExtension(app: FastifyInstance, reportId: string, maxPolls = 400) {
  let report = (await app.inject({ method: "GET", url: `/api/v1/report-drafts/${reportId}` })).json() as ReportDraft;
  let inProgress = 0; let conflicts = 0;
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const response = await autoGenerate(app, report);
    const code = response.json().error;
    if (code !== "REPORT_GENERATION_IN_PROGRESS" && code !== "REPORT_VERSION_CONFLICT" && code !== "PDF_RENDER_BUSY") return { response, inProgress, conflicts };
    if (code === "REPORT_VERSION_CONFLICT") conflicts += 1; else inProgress += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    report = (await app.inject({ method: "GET", url: `/api/v1/report-drafts/${reportId}` })).json() as ReportDraft;
  }
  throw new Error("generation did not settle");
}

export const spyCount = (fn: { mock: { calls: unknown[] } }) => fn.mock.calls.length;
export { vi };
