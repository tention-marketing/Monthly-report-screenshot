import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { ReportDraft } from "@tention/report-schema";
import {
  autoGenerate, buildHarness, clientId, createReport, FIVE_SECTIONS, FIVE_TYPES, generateLikeExtension, memoryStore, NOW, onboardClient,
  png, postgresAvailable, postgresStore, uploadCapture, uploadWithRefresh, type Harness, type HarnessStore,
} from "./test-support/concurrency-harness.js";
import { GoogleDrivePdfDelivery } from "./delivery/google-drive-delivery.js";
import { FakeDrive, GOOGLE_DOC, ROOT } from "./test-support/fake-drive.js";
import { KeyedMutex, Semaphore, SemaphoreTimeoutError } from "./concurrency.js";

/**
 * Multi-user concurrency scenarios A–J, run through the real API against the in-memory repository and, when
 * TEST_DATABASE_URL names a test database, against real PostgreSQL. Each asserts the safety invariants: no wrong-client
 * data, no duplicate canonical report, no lost update, one render / PDF / Drive PDF / Doc per report.
 */
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const PDF = "application/pdf";

type StoreFactory = { name: string; make: () => Promise<HarnessStore>; enabled: boolean };
const STORES: StoreFactory[] = [
  { name: "in-memory", make: async () => memoryStore(), enabled: true },
  { name: "PostgreSQL", make: () => postgresStore("concurrency_scenarios"), enabled: postgresAvailable },
];

for (const factory of STORES) {
  (factory.enabled ? describe : describe.skip)(`multi-user concurrency (${factory.name})`, () => {
    let store: HarnessStore;
    let h: Harness;
    beforeAll(async () => { store = await factory.make(); });
    afterAll(async () => store?.close());
    beforeEach(async () => { await store.reset(); h = buildHarness(store); });
    afterEach(async () => h?.app.close());

    const get = async (id: string) => (await h.app.inject({ method: "GET", url: `/api/v1/report-drafts/${id}` })).json() as ReportDraft;
    async function captured(index: number, month = 10): Promise<ReportDraft> {
      const report = (await createReport(h.app, clientId(index), month)).json() as ReportDraft;
      const saved = await uploadCapture(h.app, report, "overview", index, png(index * 100 + month));
      expect(saved.statusCode, saved.body).toBe(200);
      return saved.json().report;
    }

    it("A: 10 users on 10 different clients run create → capture → generate in parallel; every report is its own client's", async () => {
      await Promise.all(Array.from({ length: 10 }, (_, i) => onboardClient(h.app, i + 1)));
      const results = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
        const report = await captured(i + 1);
        const { response } = await generateLikeExtension(h.app, report.id);
        return { index: i + 1, response };
      }));
      for (const { index, response } of results) {
        expect(response.statusCode, response.body).toBe(200);
        const body = response.json();
        expect(body.report.client.id).toBe(clientId(index));
        expect(body.report.screenshots.every((shot: { clientId: string }) => shot.clientId === clientId(index))).toBe(true);
        expect(body.artifact.reportId).toBe(body.report.id);
      }
      expect(h.renderer.renders).toBe(10);
      expect(h.renderer.peak).toBeLessThanOrEqual(2);
      // One Drive PDF and one Doc per client, never "(1)" copies.
      for (let i = 1; i <= 10; i += 1) {
        expect(h.drive.named(`Harness Client ${String(i).padStart(3, "0")} - October 2026.pdf`)).toHaveLength(1);
        expect(h.drive.named(`Harness Client ${String(i).padStart(3, "0")} - October 2026`).filter((file) => file.mimeType === GOOGLE_DOC)).toHaveLength(1);
      }
      expect(h.drive.named("2026").length).toBe(1);
      expect(h.drive.named("October").length).toBe(1);
    });

    it("B: 10 users on one client, ten different months plus a weekly report, all in parallel; reports stay separate", async () => {
      await onboardClient(h.app, 1);
      const months = Array.from({ length: 10 }, (_, i) => i + 1);
      const [monthly, weekly] = await Promise.all([
        Promise.all(months.map(async (month) => { const report = await captured(1, month); return (await generateLikeExtension(h.app, report.id)).response; })),
        h.app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: clientId(1) }, reportType: "weekly", periodStart: "2026-11-02", sections: { executive_summary: "required" } } }),
      ]);
      expect(weekly.statusCode, weekly.body).toBe(201);
      const ids = new Set<string>();
      monthly.forEach((response, i) => {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().report.reportMonth).toEqual({ year: 2026, month: months[i] });
        ids.add(response.json().report.id);
      });
      expect(ids.size).toBe(10);
      const all = (await h.app.inject({ method: "GET", url: `/api/v1/report-drafts?clientId=${clientId(1)}` })).json() as ReportDraft[];
      expect(all).toHaveLength(11);
      expect(h.renderer.renders).toBe(10);
    });

    it("C: 10 users create the exact same report at once: one canonical report; the rest are told which one it is", async () => {
      await onboardClient(h.app, 1);
      const responses = await Promise.all(Array.from({ length: 10 }, () => createReport(h.app, clientId(1), 10)));
      const created = responses.filter((response) => response.statusCode === 201);
      expect(created).toHaveLength(1);
      const canonical = created[0]!.json().id;
      for (const response of responses.filter((r) => r.statusCode !== 201)) {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ error: "REPORT_DRAFT_ALREADY_EXISTS", existingReportId: canonical });
      }
      // Same for weekly: one per client + exact period.
      const weekly = await Promise.all(Array.from({ length: 10 }, () => h.app.inject({ method: "POST", url: "/api/v1/report-drafts", payload: { client: { id: clientId(1) }, reportType: "weekly", periodStart: "2026-11-02", sections: { executive_summary: "required" } } })));
      expect(weekly.filter((r) => r.statusCode === 201)).toHaveLength(1);
      const list = (await h.app.inject({ method: "GET", url: `/api/v1/report-drafts?clientId=${clientId(1)}` })).json() as ReportDraft[];
      expect(list).toHaveLength(2);
    });

    it("D: 5 sections uploaded at once to one report: stale writers conflict, refresh, and every section is kept", async () => {
      await onboardClient(h.app, 1);
      const report = (await createReport(h.app, clientId(1), 10, FIVE_SECTIONS)).json() as ReportDraft;
      const results = await Promise.all(FIVE_TYPES.map((type, i) => uploadWithRefresh(h.app, report.id, type, 1, png(500 + i))));
      results.forEach(({ response }) => expect(response.statusCode, response.body).toBe(200));
      expect(results.reduce((sum, { conflicts }) => sum + conflicts, 0)).toBeGreaterThan(0);
      const final = await get(report.id);
      expect(final.screenshots.map((shot) => shot.type).sort()).toEqual([...FIVE_TYPES].sort());
      FIVE_TYPES.forEach((type, i) => expect(final.screenshots.find((shot) => shot.type === type)!.sha256).toBe(sha(png(500 + i))));
    });

    it("E: 5 different captures of the same section with the same version: exactly one commits and it is the stored one", async () => {
      await onboardClient(h.app, 1);
      const report = (await createReport(h.app, clientId(1), 10)).json() as ReportDraft;
      const responses = await Promise.all([1, 2, 3, 4, 5].map((seed) => uploadCapture(h.app, report, "overview", 1, png(900 + seed))));
      const winners = responses.filter((response) => response.statusCode === 200);
      expect(winners).toHaveLength(1);
      responses.filter((response) => response.statusCode !== 200).forEach((response) => expect(response.json().error).toBe("REPORT_VERSION_CONFLICT"));
      const final = await get(report.id);
      expect(final.screenshots).toHaveLength(1);
      expect(final.screenshots[0]!.sha256).toBe(winners[0]!.json().sha256);
      expect(final.version).toBe(report.version + 1);
      // The same bytes sent again (a retry whose response was lost) are acknowledged without a second write.
      const winnerBytes = [1, 2, 3, 4, 5].map((seed) => png(900 + seed)).find((bytes) => sha(bytes) === winners[0]!.json().sha256)!;
      const replay = await uploadCapture(h.app, report, "overview", 1, winnerBytes);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ idempotentReplay: true, sha256: sha(winnerBytes) });
      expect((await get(report.id)).version).toBe(final.version);
    });

    it("F: 5 Generate clicks on one report: one render, one PDF artifact, one Drive PDF, one Google Doc", async () => {
      await onboardClient(h.app, 1);
      const report = await captured(1);
      const responses = await Promise.all(Array.from({ length: 5 }, () => autoGenerate(h.app, report)));
      const ok = responses.filter((r) => r.statusCode === 200);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      responses.filter((r) => r.statusCode !== 200).forEach((r) => expect(r.json().error, r.body).toBe("REPORT_GENERATION_IN_PROGRESS"));
      // Losers that wait for the winner (as the extension does) receive the same artifact without a second render.
      const joined = await Promise.all(responses.filter((r) => r.statusCode !== 200).map(() => generateLikeExtension(h.app, report.id)));
      const artifactIds = new Set([...ok.map((r) => r.json().artifact.id), ...joined.map(({ response }) => response.json().artifact.id)]);
      expect(artifactIds.size).toBe(1);
      expect(h.renderer.renders).toBe(1);
      const artifacts = (await h.app.inject({ method: "GET", url: `/api/v1/report-drafts/${report.id}/pdf-artifacts` })).json();
      if (Array.isArray(artifacts)) expect(artifacts).toHaveLength(1);
      expect(h.drive.named("Harness Client 001 - October 2026.pdf")).toHaveLength(1);
      expect(h.drive.named("Harness Client 001 - October 2026").filter((file) => file.mimeType === GOOGLE_DOC)).toHaveLength(1);
      // Delivery retried at once by two teammates: still one Drive PDF and one Doc.
      await Promise.all([1, 2, 3].map(() => h.app.inject({ method: "POST", url: `/api/v1/report-drafts/${report.id}/pdf-artifact/drive-delivery` })));
      await Promise.all([1, 2, 3].map(() => h.app.inject({ method: "POST", url: `/api/v1/report-drafts/${report.id}/pdf-artifact/google-doc`, payload: {} })));
      expect(h.drive.named("Harness Client 001 - October 2026.pdf")).toHaveLength(1);
      expect(h.drive.named("Harness Client 001 - October 2026").filter((file) => file.mimeType === GOOGLE_DOC)).toHaveLength(1);
    });

    it("G: 10 different reports generated at once go through a bounded renderer queue (concurrency 2)", async () => {
      await h.app.close();
      h = buildHarness(store, { renderConcurrency: 2, renderDelayMs: 40 });
      await Promise.all(Array.from({ length: 10 }, (_, i) => onboardClient(h.app, i + 1)));
      const reports = await Promise.all(Array.from({ length: 10 }, (_, i) => captured(i + 1)));
      const responses = await Promise.all(reports.map((report) => autoGenerate(h.app, report)));
      responses.forEach((response) => expect(response.statusCode, response.body).toBe(200));
      expect(h.renderer.renders).toBe(10);
      expect(h.renderer.peak).toBe(2);
      expect(h.bounded.stats.peakQueued).toBeGreaterThanOrEqual(1);
      expect(h.bounded.stats).toMatchObject({ active: 0, queued: 0 });
    });

    it("G2: a render that waits past the queue limit fails retryably (PDF_RENDER_BUSY) and the report can be generated again", async () => {
      await h.app.close();
      h = buildHarness(store, { renderConcurrency: 1, renderDelayMs: 120, renderQueueTimeoutMs: 30 });
      await Promise.all([1, 2].map((i) => onboardClient(h.app, i)));
      const reports = await Promise.all([1, 2].map((i) => captured(i)));
      const responses = await Promise.all(reports.map((report) => autoGenerate(h.app, report)));
      const busy = responses.find((response) => response.statusCode === 503)!;
      expect(busy.json()).toMatchObject({ error: "PDF_RENDER_BUSY", retryable: true });
      const busyReport = reports[responses.indexOf(busy)]!;
      const retried = await generateLikeExtension(h.app, busyReport.id);
      expect(retried.response.statusCode, retried.response.body).toBe(200);
    });

    it("H: responses lost to timeouts, then retried: no duplicate report, capture, render, PDF, Drive file or Doc", async () => {
      await onboardClient(h.app, 1);
      const first = await createReport(h.app, clientId(1), 10);
      const retryCreate = await createReport(h.app, clientId(1), 10);
      expect(retryCreate.json()).toMatchObject({ error: "REPORT_DRAFT_ALREADY_EXISTS", existingReportId: first.json().id });
      const report = first.json() as ReportDraft;
      const bytes = png(4242);
      expect((await uploadCapture(h.app, report, "overview", 1, bytes)).statusCode).toBe(200);
      const retryUpload = await uploadCapture(h.app, report, "overview", 1, bytes); // same stale version
      expect(retryUpload.statusCode).toBe(200);
      expect(retryUpload.json().idempotentReplay).toBe(true);
      const captured = await get(report.id);
      const generated = await autoGenerate(h.app, captured);
      expect(generated.statusCode).toBe(200);
      const retryGenerate = await autoGenerate(h.app, captured); // same stale version as the lost request
      expect(retryGenerate.statusCode, retryGenerate.body).toBe(200);
      expect(retryGenerate.json().artifact.id).toBe(generated.json().artifact.id);
      expect(h.renderer.renders).toBe(1);
      expect(h.drive.named("Harness Client 001 - October 2026.pdf")).toHaveLength(1);
      expect(h.drive.named("Harness Client 001 - October 2026").filter((file) => file.mimeType === GOOGLE_DOC)).toHaveLength(1);
    });

    it("I: Google Drive answers 429 (with Retry-After) and 503: delivery retries within bounds and succeeds once", async () => {
      await onboardClient(h.app, 1);
      const report = await captured(1);
      h.drive.failures.push({ status: 429, retryAfter: "1" }, { status: 503 }, { status: 429 });
      const response = await autoGenerate(h.app, report);
      expect(response.statusCode).toBe(200);
      expect(response.json().artifact.driveDelivery).toMatchObject({ driveUploadStatus: "uploaded" });
      expect(h.delivery.retryCount).toBe(3);
      expect(h.drive.named("Harness Client 001 - October 2026.pdf")).toHaveLength(1);
    });

    it("J: two teammates save with the same version: the stale save conflicts and never overwrites the first", async () => {
      await onboardClient(h.app, 1);
      const report = (await createReport(h.app, clientId(1), 10, FIVE_SECTIONS)).json() as ReportDraft;
      const first = await uploadCapture(h.app, report, "overview", 1, png(1));
      expect(first.statusCode).toBe(200);
      const stale = await uploadCapture(h.app, report, "top_flows", 1, png(2)); // read before the first save
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: "REPORT_VERSION_CONFLICT", currentVersion: first.json().report.version });
      const current = await get(report.id);
      expect(current.screenshots.map((shot) => shot.type)).toEqual(["overview"]);
      expect(current.version).toBe(first.json().report.version);
      // Delete with a stale version is refused too; nothing is removed.
      const staleDelete = await h.app.inject({ method: "DELETE", url: `/api/v1/report-drafts/${report.id}`, headers: { "x-expected-version": String(report.version) }, payload: { expectedVersion: report.version } });
      expect(staleDelete.statusCode).toBe(409);
      expect((await get(report.id)).id).toBe(report.id);
    });

    it("delete while generating is refused (REPORT_DELETE_BLOCKED_GENERATING) and leaves no orphan", async () => {
      await h.app.close();
      h = buildHarness(store, { renderDelayMs: 150 });
      await onboardClient(h.app, 1);
      const report = await captured(1);
      const generation = autoGenerate(h.app, report);
      let generating: ReportDraft | null = null;
      for (let i = 0; i < 100 && generating?.status !== "generating"; i += 1) { await new Promise((resolve) => setTimeout(resolve, 5)); generating = await get(report.id); }
      expect(generating!.status).toBe("generating");
      const deleted = await h.app.inject({ method: "DELETE", url: `/api/v1/report-drafts/${report.id}`, payload: { expectedVersion: generating!.version } });
      expect(deleted.statusCode, deleted.body).toBe(409);
      expect(deleted.json().error).toMatch(/REPORT_DELETE_BLOCKED_GENERATING|REPORT_GENERATING/);
      const clientDelete = await h.app.inject({ method: "DELETE", url: `/api/v1/clients/${clientId(1)}`, payload: { confirmName: "Harness Client 001" } });
      expect(clientDelete.statusCode).toBeGreaterThanOrEqual(400);
      expect((await generation).statusCode).toBe(200);
      const final = await get(report.id);
      expect(final.status).toBe("generated");
      const artifact = await h.app.inject({ method: "GET", url: `/api/v1/report-drafts/${report.id}/pdf-artifact` });
      expect(artifact.statusCode).toBe(200);
    });

    it("a generation left 'generating' by a dead process is recovered after the stale limit by another process, never earlier", async () => {
      await h.app.close();
      h = buildHarness(store, { renderDelayMs: 400 });
      await onboardClient(h.app, 1);
      const report = await captured(1);
      const dying = autoGenerate(h.app, report); // process 1: its render will finish too late to count
      let generating: ReportDraft | null = null;
      for (let i = 0; i < 100 && generating?.status !== "generating"; i += 1) { await new Promise((resolve) => setTimeout(resolve, 5)); generating = await get(report.id); }
      expect(generating!.status).toBe("generating");
      // Process 2, five minutes later (under the 10-minute limit): the generation is left alone.
      const soon = buildHarness(store, { now: new Date(NOW.getTime() + 5 * 60_000), sharedWith: h });
      expect((await autoGenerate(soon.app, generating!)).json()).toMatchObject({ error: "REPORT_GENERATION_IN_PROGRESS", retryable: true });
      await soon.app.close();
      // Process 2, an hour later: marked GENERATION_FAILED exactly once, then generated once by process 2.
      const later = buildHarness(store, { now: new Date(NOW.getTime() + 60 * 60_000), sharedWith: h });
      // The request that finds it records GENERATION_FAILED, then generates in the same call.
      const stale = await autoGenerate(later.app, generating!);
      expect(stale.statusCode, stale.body).toBe(200);
      expect(stale.json().report.status).toBe("generated");
      const settled = await generateLikeExtension(later.app, report.id);
      expect(settled.response.json().artifact.id).toBe(stale.json().artifact.id);
      expect(later.renderer.renders).toBe(1);
      // Process 1's late render can no longer record an artifact: the report has moved on.
      const late = await dying;
      expect(late.statusCode).toBeGreaterThanOrEqual(400);
      const history = (await later.app.inject({ method: "GET", url: `/api/v1/report-drafts/${report.id}/history` })).json().map(({ eventType }: { eventType: string }) => eventType);
      expect(history.filter((event: string) => event === "GENERATION_FAILED")).toHaveLength(1);
      expect(history.filter((event: string) => event === "GENERATION_SUCCEEDED")).toHaveLength(1);
      const artifacts = await store.repository.listArtifacts(report.id);
      expect(artifacts).toHaveLength(1);
      await later.app.close();
    });
  });
}

describe("Drive duplicate convergence across processes", () => {
  it("two API processes delivering the same PDF at the same moment leave exactly one Drive file (the earliest)", async () => {
    const drive = new FakeDrive();
    drive.latencyMs = 15;
    const make = () => new GoogleDrivePdfDelivery({ clientId: "c", clientSecret: "s", refreshToken: "r", rootFolderId: ROOT }, drive.fetch as unknown as typeof fetch, drive.now, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 40))), random: () => 0 });
    const input = { year: 2026, month: 10, fileName: "Client X - October 2026.pdf", bytes: Buffer.from("%PDF-1.4 x") };
    const results = await Promise.all([make(), make(), make(), make()].map((delivery) => delivery.deliver(input)));
    expect(drive.named("Client X - October 2026.pdf")).toHaveLength(1);
    expect(new Set(results.map((result) => result.fileId)).size).toBe(1);
    expect(drive.named("October").length).toBe(1);
    expect(drive.named("2026").length).toBe(1);
  });

  it("never retries 400/401/403 (non rate-limit) and stops after the bounded number of 429s", async () => {
    const drive = new FakeDrive();
    const sleeps: number[] = [];
    const delivery = new GoogleDrivePdfDelivery({ clientId: "c", clientSecret: "s", refreshToken: "r", rootFolderId: ROOT }, drive.fetch as unknown as typeof fetch, drive.now, { sleep: async (ms) => { sleeps.push(ms); }, random: () => 1, maxRetries: 3 });
    const driveOnly = (_method: string, url: URL) => url.host !== "oauth2.googleapis.com";
    drive.failures.push({ status: 403, body: { error: { message: "forbidden", errors: [{ reason: "insufficientPermissions" }] } }, match: driveOnly });
    await expect(delivery.deliver({ year: 2026, month: 10, fileName: "A.pdf", bytes: Buffer.from("%PDF-1.4") })).rejects.toMatchObject({ code: "DRIVE_REQUEST_FAILED" });
    expect(delivery.retryCount).toBe(0);
    drive.failures.push(...Array.from({ length: 10 }, () => ({ status: 429, match: driveOnly })));
    await expect(delivery.deliver({ year: 2026, month: 10, fileName: "A.pdf", bytes: Buffer.from("%PDF-1.4") })).rejects.toMatchObject({ code: "DRIVE_RATE_LIMITED" });
    expect(delivery.retryCount).toBe(3);
    expect(sleeps).toEqual([500, 1000, 2000]); // exponential, jitter at its maximum
    drive.failures.length = 0;
    drive.failures.push({ status: 429, retryAfter: "120", match: driveOnly });
    await delivery.deliver({ year: 2026, month: 10, fileName: "A.pdf", bytes: Buffer.from("%PDF-1.4") });
    expect(sleeps.at(-1)).toBe(30_000); // Retry-After honoured, capped
    drive.failures.push({ status: 403, body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } }, match: driveOnly });
    await delivery.deliver({ year: 2026, month: 10, fileName: "A.pdf", bytes: Buffer.from("%PDF-1.4") });
    expect(drive.named("A.pdf")).toHaveLength(1);
    void PDF;
  });
});

describe("in-process primitives", () => {
  it("KeyedMutex serializes one key and runs different keys in parallel", async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const task = (key: string, label: string, ms: number) => mutex.runExclusive(key, async () => { log.push(`start ${label}`); await new Promise((r) => setTimeout(r, ms)); log.push(`end ${label}`); });
    await Promise.all([task("a", "a1", 20), task("a", "a2", 1), task("b", "b1", 1)]);
    expect(log.indexOf("end a1")).toBeLessThan(log.indexOf("start a2"));
    expect(log.indexOf("start b1")).toBeLessThan(log.indexOf("end a1"));
    expect(mutex.activeKeys).toBe(0);
  });

  it("Semaphore bounds holders, keeps FIFO order, and times out waiters", async () => {
    const semaphore = new Semaphore(1, 20);
    const order: number[] = [];
    const slow = semaphore.run(async () => { await new Promise((r) => setTimeout(r, 60)); order.push(1); });
    await expect(semaphore.run(async () => { order.push(2); })).rejects.toBeInstanceOf(SemaphoreTimeoutError);
    await slow;
    await Promise.all([semaphore.run(async () => { order.push(3); }), semaphore.run(async () => { order.push(4); })]);
    expect(order).toEqual([1, 3, 4]);
    expect(semaphore.stats).toMatchObject({ active: 0, queued: 0, peakActive: 1 });
  });
});

(postgresAvailable ? describe : describe.skip)("migrations started by several API instances at once (PostgreSQL)", () => {
  it("apply each migration exactly once (advisory lock)", async () => {
    const { Pool } = await import("pg");
    const { runMigrations } = await import("./db/migrate.js");
    const base = process.env.TEST_DATABASE_URL!;
    const admin = new Pool({ connectionString: base });
    await admin.query("DROP SCHEMA IF EXISTS concurrency_migrations CASCADE");
    await admin.query("CREATE SCHEMA concurrency_migrations");
    const url = new URL(base); url.searchParams.set("options", "-c search_path=concurrency_migrations");
    const pools = [1, 2, 3].map(() => new Pool({ connectionString: url.toString(), max: 2 }));
    try {
      const applied = await Promise.all(pools.map((pool) => runMigrations(pool)));
      expect(applied.flat().length).toBe(new Set(applied.flat()).size);
      const rows = await admin.query("SELECT count(*)::int AS n FROM concurrency_migrations.schema_migrations");
      expect(rows.rows[0].n).toBe(applied.flat().length);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
      await admin.query("DROP SCHEMA IF EXISTS concurrency_migrations CASCADE");
      await admin.end();
    }
  });
});
