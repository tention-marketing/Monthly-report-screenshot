import { InMemoryClientDeletionRepository, InMemoryClientReportTargetsRepository, InMemoryReportDraftRepository, ReportPersistenceError, type ClientDeletionRepository, type ClientReportTargetsRepository, type ReportDraftRepository } from "@tention/report-domain";
import { createSharedPostgresPool } from "./pool.js";
import { PostgresClientDeletionRepository } from "./postgres-client-deletion-repository.js";
import { PostgresClientReportTargetsRepository } from "./postgres-client-report-targets-repository.js";
import { PostgresReportDraftRepository } from "./postgres-report-draft-repository.js";

export interface StorageConfiguration {
  DATABASE_URL?: string;
  REPORT_STORAGE_MODE?: string;
}

export function createConfiguredRepository(environment: StorageConfiguration): ReportDraftRepository {
  if (environment.DATABASE_URL) {
    return new PostgresReportDraftRepository(createSharedPostgresPool(environment.DATABASE_URL));
  }
  if (environment.REPORT_STORAGE_MODE === "memory") return new InMemoryReportDraftRepository();
  throw new ReportPersistenceError(
    "DATABASE_UNAVAILABLE",
    "DATABASE_URL is required. Set REPORT_STORAGE_MODE=memory only for explicit non-production use.",
  );
}

export function createConfiguredClientReportTargetsRepository(environment: StorageConfiguration): ClientReportTargetsRepository {
  if (environment.DATABASE_URL) return new PostgresClientReportTargetsRepository(createSharedPostgresPool(environment.DATABASE_URL));
  if (environment.REPORT_STORAGE_MODE === "memory") return new InMemoryClientReportTargetsRepository();
  throw new ReportPersistenceError(
    "DATABASE_UNAVAILABLE",
    "DATABASE_URL is required. Set REPORT_STORAGE_MODE=memory only for explicit non-production use.",
  );
}

/**
 * Delete Client spans the client setup and every report table, so it runs in one transaction on one connection.
 * In memory mode it is only available over the two in-memory repositories the app was given.
 */
export function createConfiguredClientDeletionRepository(
  environment: StorageConfiguration, repository: ReportDraftRepository, targets: ClientReportTargetsRepository,
): ClientDeletionRepository | null {
  if (environment.DATABASE_URL) return new PostgresClientDeletionRepository(createSharedPostgresPool(environment.DATABASE_URL));
  return inMemoryClientDeletion(repository, targets);
}
export function inMemoryClientDeletion(repository: ReportDraftRepository, targets: ClientReportTargetsRepository): ClientDeletionRepository | null {
  return repository instanceof InMemoryReportDraftRepository && targets instanceof InMemoryClientReportTargetsRepository
    ? new InMemoryClientDeletionRepository(repository, targets) : null;
}
