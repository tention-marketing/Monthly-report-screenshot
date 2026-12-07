import type { ReportDraft, ReportPdfArtifact } from "@tention/report-schema";
import type { InMemoryClientReportTargetsRepository } from "./client-report-targets.js";
import { ReportPersistenceError } from "./persistence-error.js";
import type { InMemoryReportDraftRepository } from "./index.js";

/**
 * Delete Client: removes one client (by its stable client ID, never its display name) and every record that belongs
 * only to it — the client setup row (profile, timezone, currency, conversion metric, verified Klaviyo account and
 * sources), its report drafts (sections, screenshot metadata), their lifecycle history and their PDF artifact rows
 * (with Drive / Google Doc delivery metadata) — in one atomic step: everything or nothing.
 *
 * External Google Drive files and Google Docs are never deleted. Local screenshot/PDF files are not part of the
 * transaction; the caller removes them after a successful commit using the returned storage keys.
 */
export interface ClientDeletionResult {
  clientId: string;
  /** The deleted reports exactly as they were stored (for local-asset cleanup and the response). */
  reports: ReportDraft[];
  /** The deleted PDF artifact rows (for local PDF cleanup and the count of Drive files left in place). */
  artifacts: ReportPdfArtifact[];
}

export interface ClientDeletionRepository {
  /**
   * Throws CLIENT_NOT_FOUND when no client profile exists for this ID, CLIENT_DELETE_BLOCKED_GENERATING when one of
   * its reports is generating (nothing is deleted), and CLIENT_DELETE_FAILED / DATABASE_UNAVAILABLE on failure (nothing
   * is deleted).
   */
  deleteClient(clientId: string): Promise<ClientDeletionResult>;
}

export function clientNotFound(): ReportPersistenceError {
  return new ReportPersistenceError("CLIENT_NOT_FOUND", "This client no longer exists.");
}
export function clientDeleteBlockedGenerating(): ReportPersistenceError {
  return new ReportPersistenceError("CLIENT_DELETE_BLOCKED_GENERATING", "A report for this client is currently generating. Try again after generation finishes.");
}

/** Non-production: both in-memory repositories are planned first and committed together only when every check passes. */
export class InMemoryClientDeletionRepository implements ClientDeletionRepository {
  constructor(private readonly drafts: InMemoryReportDraftRepository, private readonly targets: InMemoryClientReportTargetsRepository) {}

  async deleteClient(clientId: string): Promise<ClientDeletionResult> {
    // Synchronous from plan to commit: no other request can interleave, so the step is atomic.
    const client = this.targets.planClientDeletion(clientId);
    if (!client.existing?.profile) throw clientNotFound();
    const reports = this.drafts.planClientReportsDeletion(clientId);
    if (reports.reports.some(({ status }) => status === "generating")) throw clientDeleteBlockedGenerating();
    reports.commit();
    client.commit();
    return { clientId, reports: reports.reports, artifacts: reports.artifacts };
  }
}
