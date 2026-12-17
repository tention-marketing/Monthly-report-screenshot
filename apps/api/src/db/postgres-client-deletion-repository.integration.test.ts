import { isolatedSchemaUrl } from "../test-support/isolated-schema.js";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createReportDraft } from "@tention/report-domain";
import { runMigrations } from "./migrate.js";
import { PostgresClientDeletionRepository } from "./postgres-client-deletion-repository.js";
import { PostgresClientReportTargetsRepository } from "./postgres-client-report-targets-repository.js";
import { PostgresReportDraftRepository } from "./postgres-report-draft-repository.js";

const testUrl = process.env.TEST_DATABASE_URL;
const isSafeTestUrl = (() => {
  if (!testUrl) return false;
  try { return new URL(testUrl).pathname.toLowerCase().includes("test"); } catch { return false; }
})();
const suite = isSafeTestUrl ? describe : describe.skip;

suite("PostgresClientDeletionRepository with real PostgreSQL", () => {
  let pool: Pool;
  let drafts: PostgresReportDraftRepository;
  let targets: PostgresClientReportTargetsRepository;
  const now = new Date("2026-11-06T12:00:00Z");
  const profile = (name: string, metric: string) => ({ businessReview: null, sourceUrls: null, primaryEmailList: null, primarySmsList: null, welcomeFlow: null, welcomeFlowListing: null, customerSegment: null, nonCustomerSegment: null, signupForms: null, profile: { name, timezone: "America/New_York", currency: "USD", conversionMetric: { label: "Placed Order", providerMetricId: metric }, sections: null } });
  const report = (clientId: string, month: number) => drafts.create(createReportDraft({ client: { id: clientId, name: clientId, timezone: "America/New_York", currency: "USD" }, reportMonth: { year: 2026, month }, sections: { executive_summary: "required" } }, { now }));
  const artifact = async (reportId: string) => pool.query(`INSERT INTO report_pdf_artifacts (id, report_id, storage_key, mime_type, byte_size, sha256, source_fingerprint, template_version, generated_at, drive_delivery)
    VALUES ($1, $2, $3, 'application/pdf', 10, $4, $4, 'tention-monthly-v1', $5, $6::jsonb)`, [crypto.randomUUID(), reportId, `reports/${reportId}/report.pdf`, "a".repeat(64), now.toISOString(), JSON.stringify({ driveUploadStatus: "uploaded", driveFileName: "Report.pdf", driveFileId: "drive-file", driveFolderId: "drive-folder", driveWebViewLink: null, driveUploadedAt: now.toISOString(), driveUploadAction: "created", driveErrorCode: null, driveAttemptedAt: now.toISOString() })]);
  const count = async (sql: string, params: unknown[]) => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]!.n);

  beforeAll(async () => {
    pool = new Pool({ connectionString: await isolatedSchemaUrl(testUrl!, "it_client_deletion_suite") });
    await pool.query("DROP TABLE IF EXISTS report_pdf_artifacts, report_lifecycle_events, client_report_targets, report_drafts, schema_migrations CASCADE");
    await runMigrations(pool);
  });
  beforeEach(async () => {
    await pool.query("DROP TRIGGER IF EXISTS fail_client_delete ON client_report_targets");
    await pool.query("TRUNCATE report_pdf_artifacts, report_lifecycle_events, client_report_targets, report_drafts");
    drafts = new PostgresReportDraftRepository(pool); targets = new PostgresClientReportTargetsRepository(pool);
    await targets.save("bling-d-up", profile("Bling'd Up", "BLmet1"), now);
    await targets.save("steven-dann", profile("Bling'd Up", "SDmet1"), now);
  });
  afterAll(async () => pool.end());

  it("removes the client row, its reports, lifecycle events and artifacts; the same-named other client is untouched", async () => {
    const mine = [await report("bling-d-up", 10), await report("bling-d-up", 9)];
    await artifact(mine[0]!.id);
    const theirs = await report("steven-dann", 10);
    await artifact(theirs.id);
    const result = await new PostgresClientDeletionRepository(pool).deleteClient("bling-d-up");
    expect(result.reports.map(({ id }) => id).sort()).toEqual(mine.map(({ id }) => id).sort());
    expect(result.artifacts).toHaveLength(1);
    expect(await count("client_report_targets WHERE client_id = $1", ["bling-d-up"])).toBe(0);
    expect(await count("report_drafts WHERE client_id = $1", ["bling-d-up"])).toBe(0);
    expect(await count("report_lifecycle_events WHERE report_id = ANY($1::uuid[])", [mine.map(({ id }) => id)])).toBe(0);
    expect(await count("report_pdf_artifacts WHERE report_id = ANY($1::uuid[])", [mine.map(({ id }) => id)])).toBe(0);
    expect(await drafts.getById(theirs.id)).toEqual(theirs);
    expect(await drafts.listArtifacts(theirs.id)).toHaveLength(1);
    expect((await targets.get("steven-dann")).profile?.name).toBe("Bling'd Up");
  });

  it("is atomic: a failure on the last statement leaves every row in place", async () => {
    const mine = await report("bling-d-up", 10);
    await artifact(mine.id);
    await pool.query("CREATE OR REPLACE FUNCTION fail_client_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$ LANGUAGE plpgsql");
    await pool.query("CREATE TRIGGER fail_client_delete BEFORE DELETE ON client_report_targets FOR EACH ROW EXECUTE FUNCTION fail_client_delete()");
    await expect(new PostgresClientDeletionRepository(pool).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "CLIENT_DELETE_FAILED" });
    expect(await drafts.getById(mine.id)).toEqual(mine);
    expect(await drafts.getHistory(mine.id)).toHaveLength(1);
    expect(await drafts.listArtifacts(mine.id)).toHaveLength(1);
    expect((await targets.get("bling-d-up")).profile).not.toBeNull();
  });

  it("refuses a missing client and a generating report without deleting anything", async () => {
    await expect(new PostgresClientDeletionRepository(pool).deleteClient("nobody")).rejects.toMatchObject({ code: "CLIENT_NOT_FOUND" });
    const mine = await report("bling-d-up", 10);
    await pool.query("UPDATE report_drafts SET status = 'generating' WHERE id = $1", [mine.id]);
    await expect(new PostgresClientDeletionRepository(pool).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "CLIENT_DELETE_BLOCKED_GENERATING" });
    expect(await count("report_drafts WHERE client_id = $1", ["bling-d-up"])).toBe(1);
    expect((await targets.get("bling-d-up")).profile).not.toBeNull();
  });
});
