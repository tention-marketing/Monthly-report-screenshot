import { release, rollback } from "./pool.js";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  clientDeleteBlockedGenerating, clientNotFound, ReportPersistenceError,
  type ClientDeletionRepository, type ClientDeletionResult,
} from "@tention/report-domain";
import { parseArtifactRow, parseDraftRow, type ArtifactRow, type DraftRow } from "./postgres-report-draft-repository.js";

interface TargetRow extends QueryResultRow { client_id: string; has_profile: boolean }

/**
 * Delete Client in one PostgreSQL transaction on one connection. Every statement is scoped by the stable client ID
 * (`client_report_targets.client_id`, `report_drafts.client_id`) or by the report IDs selected for that client ID —
 * never by display name. The client row and its reports are locked first, so a concurrent save, generation or report
 * creation cannot slip in between the checks and the deletes. Any failure rolls the whole deletion back.
 *
 * Tables (migrations 001–008): client_report_targets, report_drafts, report_lifecycle_events (FK without cascade, so
 * deleted explicitly), report_pdf_artifacts (FK ON DELETE CASCADE; deleted explicitly anyway for clarity; holds the
 * Drive / Google Doc delivery metadata). Google Drive files and Google Docs themselves are never touched.
 */
export class PostgresClientDeletionRepository implements ClientDeletionRepository {
  constructor(private readonly pool: Pick<Pool, "connect">) {}

  async deleteClient(clientId: string): Promise<ClientDeletionResult> {
    let client: PoolClient;
    try { client = await this.pool.connect(); }
    catch { throw new ReportPersistenceError("DATABASE_UNAVAILABLE", "PostgreSQL persistence operation failed."); }
    try {
      await client.query("BEGIN");
      const target = await client.query<TargetRow>(
        "SELECT client_id, (targets -> 'profile') IS NOT NULL AND jsonb_typeof(targets -> 'profile') = 'object' AS has_profile FROM client_report_targets WHERE client_id = $1 FOR UPDATE",
        [clientId],
      );
      if (!target.rows[0]?.has_profile) throw clientNotFound();
      const drafts = await client.query<DraftRow>("SELECT * FROM report_drafts WHERE client_id = $1 ORDER BY created_at ASC, id ASC FOR UPDATE", [clientId]);
      if (drafts.rows.some(({ status }) => status === "generating")) throw clientDeleteBlockedGenerating();
      const reportIds = drafts.rows.map(({ id }) => id);
      const artifacts = reportIds.length ? (await client.query<ArtifactRow>("SELECT * FROM report_pdf_artifacts WHERE report_id = ANY($1::uuid[]) ORDER BY generated_at DESC, id DESC", [reportIds])).rows : [];
      // A stored row that cannot be read is never deleted blindly (its local assets could not be cleaned up): the
      // parse error rolls the whole deletion back.
      const reports = drafts.rows.map(parseDraftRow);
      const parsedArtifacts = artifacts.map(parseArtifactRow);
      if (reportIds.length) {
        await client.query("DELETE FROM report_lifecycle_events WHERE report_id = ANY($1::uuid[])", [reportIds]);
        await client.query("DELETE FROM report_pdf_artifacts WHERE report_id = ANY($1::uuid[])", [reportIds]);
        const removed = await client.query("DELETE FROM report_drafts WHERE client_id = $1 AND id = ANY($2::uuid[])", [clientId, reportIds]);
        if (removed.rowCount !== reportIds.length) throw new ReportPersistenceError("CLIENT_DELETE_FAILED", "Client reports changed during deletion.");
      }
      // A report of this client committed by a concurrent request after the select would be orphaned: refuse instead.
      const remaining = await client.query("SELECT 1 FROM report_drafts WHERE client_id = $1 LIMIT 1", [clientId]);
      if (remaining.rowCount) throw new ReportPersistenceError("CLIENT_DELETE_FAILED", "A report was added to this client during deletion.");
      const removedClient = await client.query("DELETE FROM client_report_targets WHERE client_id = $1", [clientId]);
      if (removedClient.rowCount !== 1) throw new ReportPersistenceError("CLIENT_DELETE_FAILED", "Client setup changed during deletion.");
      await client.query("COMMIT");
      return { clientId, reports, artifacts: parsedArtifacts };
    } catch (error) {
      await rollback(client);
      if (error instanceof ReportPersistenceError) throw error;
      throw new ReportPersistenceError("CLIENT_DELETE_FAILED", "Client could not be deleted.");
    } finally { release(client); }
  }
}
