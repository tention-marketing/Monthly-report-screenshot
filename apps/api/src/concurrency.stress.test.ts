import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { ReportDraft, ScreenshotType } from "@tention/report-schema";
import {
  buildHarness, clientId, clientName, FIVE_SECTIONS, FIVE_TYPES, onboardClient, png, postgresAvailable, postgresStore, proofFor, sourceFor, type HarnessStore,
} from "./test-support/concurrency-harness.js";
import { GOOGLE_DOC } from "./test-support/fake-drive.js";

/**
 * Load test (opt-in: STRESS=1 and TEST_DATABASE_URL): 10, 25, then 50 virtual users, each a teammate's extension
 * creating its report, saving five captures and generating, against real PostgreSQL (pool max 10), a bounded renderer
 * (2 at once), and a fake Google Drive that rate-limits 5 % of calls. Users are deliberately paired on the same report
 * so conflicts, replays and joined generations happen. Prints the metrics and asserts the safety invariants.
 */
const enabled = postgresAvailable && process.env.STRESS === "1";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const percentile = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0; };

(enabled ? describe : describe.skip)("stress: virtual users against PostgreSQL", () => {
  let store: HarnessStore;
  beforeAll(async () => { store = await postgresStore("concurrency_stress", Number(process.env.PG_POOL_MAX ?? 10)); }, 60_000);
  afterAll(async () => store?.close());
  const results: Record<string, unknown>[] = [];
  afterAll(() => { console.log(`\nSTRESS RESULTS\n${JSON.stringify(results, null, 2)}`); });

  for (const users of [10, 25, 50]) {
    it(`${users} virtual users`, async () => {
      await store.reset();
      const h = buildHarness(store, { renderConcurrency: 2, renderDelayMs: 60, renderQueueTimeoutMs: 120_000 });
      h.drive.rateLimitShare = 0.05;
      const latencies: number[] = []; let requests = 0; let failures = 0; let conflicts = 0; let inProgress = 0; let replays = 0;
      const unexpected: string[] = [];
      let poolPeak = { total: 0, waiting: 0 };
      const sampler = setInterval(() => { const stats = store.poolStats!(); poolPeak = { total: Math.max(poolPeak.total, stats.total), waiting: Math.max(poolPeak.waiting, stats.waiting) }; }, 2);
      const call = async (app: FastifyInstance, options: InjectOptions) => {
        const started = performance.now();
        const response = await app.inject(options);
        latencies.push(performance.now() - started); requests += 1;
        const code = response.statusCode >= 400 ? response.json().error : null;
        if (code === "REPORT_VERSION_CONFLICT" || code === "REPORT_DRAFT_ALREADY_EXISTS") conflicts += 1;
        else if (code === "REPORT_GENERATION_IN_PROGRESS" || code === "PDF_RENDER_BUSY") inProgress += 1;
        else if (response.statusCode >= 400) { failures += 1; unexpected.push(`${options.method} ${options.url}: ${response.statusCode} ${response.body.slice(0, 200)}`); }
        if (response.statusCode === 200 && response.json().idempotentReplay) replays += 1;
        return response;
      };
      const clients = Math.max(2, Math.floor(users / 5));
      const months = [7, 8, 9];
      const keyOf = (user: number) => ({ client: user % clients + 1, month: months[Math.floor(user / clients) % months.length]! });
      // Users sharing a report capture identical bytes per section (the same Klaviyo screen), so the canonical
      // outcome is fully determined and every ack can be checked against the stored record.
      const bytesFor = (client: number, month: number, type: ScreenshotType) => png(client * 1000 + month * 10 + FIVE_TYPES.indexOf(type));
      const started = performance.now();
      await Promise.all(Array.from({ length: clients }, (_, i) => onboardClient(h.app, i + 1)));
      const acks: Array<{ reportId: string; type: ScreenshotType; sha: string; client: string }> = [];
      const generated: Array<{ reportId: string; artifactId: string; client: string }> = [];

      await Promise.all(Array.from({ length: users }, async (_, user) => {
        const { client, month } = keyOf(user);
        const created = await call(h.app, { method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: clientId(client) }, reportMonth: { year: 2026, month }, sections: FIVE_SECTIONS } });
        const reportId: string = created.statusCode === 201 ? created.json().id : created.json().existingReportId;
        if (!reportId) { unexpected.push(`user ${user}: no report id (${created.body.slice(0, 200)})`); return; }
        for (const type of [...FIVE_TYPES].sort(() => Math.random() - 0.5)) {
          for (let attempt = 0; attempt < 30; attempt += 1) {
            const report = (await call(h.app, { method: "GET", url: `/api/v1/report-drafts/${reportId}` })).json() as ReportDraft;
            if (report.status === "generating" || report.status === "generated") break; // the paired user already finished
            const bytes = bytesFor(client, month, type);
            const response = await call(h.app, { method: "PUT", url: `/api/v1/report-drafts/${reportId}/screenshots/${type}/automatic-image`, headers: {
              "content-type": "image/png", "x-expected-version": String(report.version), "x-period-confirmed": "true",
              "x-capture-proof": JSON.stringify(proofFor(type, report)), "x-source-url": sourceFor(type, client),
              "x-expected-client-id": clientId(client), "x-expected-report-month": `2026-${String(month).padStart(2, "0")}`,
            }, payload: bytes });
            if (response.statusCode === 200) { acks.push({ reportId, type, sha: response.json().sha256, client: response.json().clientId }); break; }
            if (response.json().error !== "REPORT_VERSION_CONFLICT" && response.json().error !== "REPORT_GENERATING") break;
          }
        }
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const report = (await call(h.app, { method: "GET", url: `/api/v1/report-drafts/${reportId}` })).json() as ReportDraft;
          const response = await call(h.app, { method: "POST", url: `/api/v1/report-drafts/${reportId}/auto-generate`, payload: { expectedVersion: report.version, expectedReportMonth: report.reportMonth } });
          if (response.statusCode === 200) { generated.push({ reportId, artifactId: response.json().artifact.id, client: response.json().report.client.id }); break; }
          const code = response.json().error;
          if (!["REPORT_GENERATION_IN_PROGRESS", "REPORT_VERSION_CONFLICT", "PDF_RENDER_BUSY", "REQUIRED_SCREENSHOT_ASSET_MISSING", "REPORT_VALIDATION_FAILED"].includes(code)) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }));
      clearInterval(sampler);
      const elapsedMs = performance.now() - started;

      // Invariants, from the database itself.
      const reports = (await h.app.inject({ method: "GET", url: "/api/v1/report-drafts" })).json() as ReportDraft[];
      const identities = new Set(reports.map((report) => `${report.client.id}|${report.reportMonth.year}-${report.reportMonth.month}`));
      const duplicateCanonical = reports.length - identities.size;
      let wrongClient = 0; let lostUpdates = 0; let duplicateArtifacts = 0; let duplicateDrive = 0; let duplicateDocs = 0; let notGenerated = 0;
      for (const report of reports) {
        const expectedClient = report.client.id;
        if (report.screenshots.some((shot) => shot.clientId !== expectedClient)) wrongClient += 1;
        if (report.status !== "generated") notGenerated += 1;
        const clientIndex = Number(expectedClient.split("-").at(-1));
        for (const type of FIVE_TYPES) {
          const stored = report.screenshots.find((shot) => shot.type === type);
          if (acks.some((ack) => ack.reportId === report.id && ack.type === type) && stored?.sha256 !== sha(bytesFor(clientIndex, report.reportMonth.month, type))) lostUpdates += 1;
        }
        const artifacts = await store.repository.listArtifacts(report.id);
        if (artifacts.length > 1) duplicateArtifacts += artifacts.length - 1;
        const name = `${clientName(clientIndex)} - ${new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2026, report.reportMonth.month - 1, 1)))} 2026`;
        duplicateDrive += Math.max(0, h.drive.named(`${name}.pdf`).length - 1);
        duplicateDocs += Math.max(0, h.drive.named(name).filter((file) => file.mimeType === GOOGLE_DOC).length - 1);
      }
      wrongClient += acks.filter((ack) => reports.find((report) => report.id === ack.reportId)?.client.id !== ack.client).length;
      wrongClient += generated.filter((item) => reports.find((report) => report.id === item.reportId)?.client.id !== item.client).length;
      const summary = {
        virtualUsers: users, distinctReports: reports.length, requests, elapsedMs: Math.round(elapsedMs),
        successRate: `${(((requests - failures) / requests) * 100).toFixed(2)}%`, unexpectedFailures: failures,
        latencyMs: { p50: Math.round(percentile(latencies, 50)), p95: Math.round(percentile(latencies, 95)), p99: Math.round(percentile(latencies, 99)) },
        dbConnections: { poolMax: Number(process.env.PG_POOL_MAX ?? 10), peakOpen: poolPeak.total, peakWaiting: poolPeak.waiting },
        pdfQueue: { renders: h.renderer.renders, peakConcurrentRenders: h.renderer.peak, peakQueued: h.bounded.stats.peakQueued },
        retries: { googleApi: h.delivery.retryCount, google429Injected: h.drive.rateLimited },
        conflicts: { versionOrDuplicateCreate: conflicts, generationInProgressOrBusy: inProgress, idempotentReplays: replays },
        invariants: { wrongClient, corruptedOrNotGenerated: notGenerated, duplicateCanonicalReports: duplicateCanonical, lostUpdates, duplicatePdfArtifacts: duplicateArtifacts, duplicateDrivePdfs: duplicateDrive, duplicateDocs },
      };
      results.push(summary);
      await h.app.close();
      expect(unexpected, unexpected.slice(0, 5).join("\n")).toEqual([]);
      expect(summary.invariants).toEqual({ wrongClient: 0, corruptedOrNotGenerated: 0, duplicateCanonicalReports: 0, lostUpdates: 0, duplicatePdfArtifacts: 0, duplicateDrivePdfs: 0, duplicateDocs: 0 });
      expect(h.renderer.renders).toBe(reports.length);
      expect(h.renderer.peak).toBeLessThanOrEqual(2);
    }, 240_000);
  }
});
