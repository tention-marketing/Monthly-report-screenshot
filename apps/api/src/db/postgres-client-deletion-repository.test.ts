import { describe, expect, it } from "vitest";
import { createReportDraft } from "@tention/report-domain";
import { PostgresClientDeletionRepository } from "./postgres-client-deletion-repository.js";

/** Transaction semantics of Delete Client against a scripted connection (the real-PostgreSQL suite runs with TEST_DATABASE_URL). */
const now = new Date("2026-11-06T12:00:00Z");
const draft = createReportDraft({ client: { id: "bling-d-up", name: "Bling'd Up", timezone: "America/New_York", currency: "USD" }, reportMonth: { year: 2026, month: 10 }, sections: { executive_summary: "required" } }, { now });
const draftRow = {
  id: draft.id, client_id: draft.client.id, client_name: draft.client.name, client_timezone: draft.client.timezone, client_currency: "USD",
  report_year: 2026, report_month: 10, period_start: "2026-10-01", period_end: "2026-10-31", previous_period_start: "2026-09-01", previous_period_end: "2026-09-30",
  status: "draft", sections: draft.sections, screenshots: [], validation: draft.validation, version: 1, created_at: draft.createdAt, updated_at: draft.updatedAt, client_setup_snapshot: null,
};

function scripted(options: { failOn?: RegExp; hasProfile?: boolean; status?: string } = {}) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  let released = false;
  const connection = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (options.failOn?.test(sql)) throw Object.assign(new Error("connection reset"), { code: "08006" });
      if (sql.startsWith("SELECT client_id")) return { rows: [{ client_id: "bling-d-up", has_profile: options.hasProfile ?? true }], rowCount: 1 };
      if (sql.startsWith("SELECT * FROM report_drafts")) return { rows: [{ ...draftRow, status: options.status ?? "draft" }], rowCount: 1 };
      if (sql.startsWith("SELECT * FROM report_pdf_artifacts")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT 1 FROM report_drafts")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("DELETE FROM report_drafts")) return { rows: [], rowCount: 1 };
      if (sql.startsWith("DELETE FROM client_report_targets")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release() { released = true; },
  };
  return { pool: { connect: async () => connection as never }, statements, released: () => released };
}
const sqlOf = (statements: Array<{ sql: string }>) => statements.map(({ sql }) => sql.split(/\s+/).slice(0, 3).join(" "));

describe("PostgresClientDeletionRepository", () => {
  it("deletes everything of one client ID in one transaction, scoped by that ID and its report IDs", async () => {
    const { pool, statements, released } = scripted();
    const result = await new PostgresClientDeletionRepository(pool).deleteClient("bling-d-up");
    expect(result).toMatchObject({ clientId: "bling-d-up", reports: [{ id: draft.id }], artifacts: [] });
    expect(sqlOf(statements)).toEqual([
      "BEGIN", "SELECT client_id, (targets", "SELECT * FROM", "SELECT * FROM", "DELETE FROM report_lifecycle_events", "DELETE FROM report_pdf_artifacts",
      "DELETE FROM report_drafts", "SELECT 1 FROM", "DELETE FROM client_report_targets", "COMMIT",
    ]);
    for (const { sql, params } of statements.filter(({ sql }) => sql.startsWith("DELETE") || sql.startsWith("SELECT"))) {
      expect(params[0] === "bling-d-up" || JSON.stringify(params[0]) === JSON.stringify([draft.id]), sql).toBe(true);
      expect(sql).not.toMatch(/name/i);
    }
    expect(released()).toBe(true);
  });

  it.each([
    ["the client setup delete", /^DELETE FROM client_report_targets/],
    ["the report delete", /^DELETE FROM report_drafts/],
    ["the lifecycle delete", /^DELETE FROM report_lifecycle_events/],
    ["COMMIT", /^COMMIT/],
  ])("rolls everything back when %s fails, and never commits", async (_label, failOn) => {
    const { pool, statements, released } = scripted({ failOn });
    await expect(new PostgresClientDeletionRepository(pool).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "CLIENT_DELETE_FAILED" });
    const sql = sqlOf(statements);
    expect(sql.at(-1)).toBe("ROLLBACK");
    if (!failOn.test("COMMIT")) expect(sql).not.toContain("COMMIT");
    expect(released()).toBe(true);
  });

  it("refuses a missing client and a client with a generating report before deleting anything", async () => {
    const missing = scripted({ hasProfile: false });
    await expect(new PostgresClientDeletionRepository(missing.pool).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "CLIENT_NOT_FOUND" });
    expect(sqlOf(missing.statements).filter((sql) => sql.startsWith("DELETE"))).toEqual([]);
    expect(sqlOf(missing.statements).at(-1)).toBe("ROLLBACK");
    const generating = scripted({ status: "generating" });
    await expect(new PostgresClientDeletionRepository(generating.pool).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "CLIENT_DELETE_BLOCKED_GENERATING" });
    expect(sqlOf(generating.statements).filter((sql) => sql.startsWith("DELETE"))).toEqual([]);
  });

  it("reports DATABASE_UNAVAILABLE when no connection can be opened", async () => {
    await expect(new PostgresClientDeletionRepository({ connect: async () => { throw new Error("ECONNREFUSED"); } } as never).deleteClient("bling-d-up")).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });
});
