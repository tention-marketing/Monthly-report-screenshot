import { existsSync, readFileSync } from "node:fs";
import { KeyedMutex, positiveIntegerSetting } from "../concurrency.js";
import type { ReportDraftRepository } from "@tention/report-domain";
import { reportTypeOf, type ReportDraft, type ReportGoogleDoc, type ReportPdfArtifact, type ReportPdfDriveDelivery } from "@tention/report-schema";

/**
 * Google Drive delivery of a canonical PDF artifact: ROOT / <year> / <Month> / "<Client> - <Month> <year>.pdf".
 * Drive is an archive copy only. A failed delivery is recorded on the artifact and can be retried from the
 * already-generated PDF; it never touches the canonical artifact, the report, or Klaviyo capture.
 */
export interface PdfDriveDeliveryInput {
  year: number; month: number; fileName: string; bytes: Buffer;
  /**
   * Weekly reports only: the folders under ROOT (Weekly / <year> / <start> to <end> / <client>) and the Tention marker
   * the PDF must carry. Monthly delivery passes neither and keeps ROOT / <year> / <Month> exactly as before.
   */
  folderPath?: readonly string[];
  weekly?: { clientId: string; periodStart: string; periodEnd: string };
}
export interface PdfDriveDeliveryResult { fileId: string; folderId: string; webViewLink: string | null; action: "created" | "updated" }
export interface PdfDriveDelivery { deliver(input: PdfDriveDeliveryInput): Promise<PdfDriveDeliveryResult> }

/**
 * Editable Google Doc copy in the same month folder. A Doc already recorded by Tention is updated in place only if its
 * Drive version still matches what Tention last wrote; otherwise someone edited it in Drive and it is not overwritten
 * unless the caller explicitly forces it.
 */
/**
 * `expected` is what Tention last wrote: its Doc ID, Drive's modifiedTime right after that write (or, for Docs written
 * before modifiedTime was recorded, the time Tention recorded the write), and Drive's version (kept as metadata only).
 */
export interface GoogleDocSyncInput {
  year: number; month: number; name: string; html: string; expected: { docId: string; version: string; modifiedTime?: string | null; writtenAt?: string | null } | null; force: boolean;
  /** The report's client: part of the Tention marker written onto the Doc, so a recreated report can recognise it. */
  clientId?: string;
  /** Explicit adoption of this exact existing Doc (same name, month folder and type), after a person chose it. */
  adoptDocId?: string | null;
  /** Weekly reports only (see PdfDriveDeliveryInput). */
  folderPath?: readonly string[];
  weekly?: { periodStart: string; periodEnd: string };
}
export interface GoogleDocSyncResult { docId: string; folderId: string; webViewLink: string | null; version: string; modifiedTime: string | null; action: "created" | "updated"; managedBy: "created" | "record" | "marker" | "adopted" }

/**
 * Tention's marker on a Doc it writes (Drive appProperties: visible only to Tention's own OAuth app). Written in the same
 * request as the content, so it never counts as a later modification. Identifies the report by client and month, not by
 * report ID, so a report deleted and created again still recognises its Doc.
 */
const MARKER_TOLERANCE_MS = 120_000;
function tentionMarker(clientId: string, year: number, month: number, writtenAt: string): Record<string, string> {
  return { tentionManaged: "true", tentionClientId: clientId, tentionReportMonth: `${year}-${String(month).padStart(2, "0")}`, tentionWrittenAt: writtenAt };
}
/**
 * Weekly marker: identifies the report by client + exact week. It deliberately has no tentionReportMonth, and the monthly
 * marker has no tentionReportPeriod, so a weekly Doc or PDF can never be taken for a monthly one, or the reverse.
 */
function tentionWeeklyMarker(clientId: string, periodStart: string, periodEnd: string, writtenAt: string): Record<string, string> {
  return { tentionManaged: "true", tentionClientId: clientId, tentionReportType: "weekly", tentionReportPeriod: `${periodStart}..${periodEnd}`, tentionWrittenAt: writtenAt };
}
export interface ReportGoogleDocSync { syncGoogleDoc(input: GoogleDocSyncInput): Promise<GoogleDocSyncResult> }

export class DriveDeliveryError extends Error {
  /** For a Doc Tention found but would not overwrite: where it is, so it can be opened (never secrets). */
  constructor(readonly code: string, message: string, readonly details: { docId?: string; webViewLink?: string | null; folderId?: string } = {}) { super(message); this.name = "DriveDeliveryError"; }
}

export interface GoogleDriveOAuthConfig { clientId: string; clientSecret: string; refreshToken: string; rootFolderId: string }

const FOLDER = "application/vnd.google-apps.folder";
const PDF = "application/pdf";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const ALL_DRIVES = "supportsAllDrives=true";

export function driveMonthFolderName(month: number): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1)));
}

type NamedReport = Pick<ReportDraft, "client" | "reportMonth"> & Partial<Pick<ReportDraft, "reportType" | "period">>;

/** Deterministic per client + report month (weekly: client + exact week), so a regenerated report replaces its Drive copy. */
export function driveFileName(draft: NamedReport): string {
  return `${googleDocName(draft)}.pdf`;
}

/** Drive-safe client name: control characters and path separators removed, whitespace collapsed. */
export function driveClientName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f/\\]+/g, " ").replace(/\s+/g, " ").trim() || "Client";
}

/** The editable Doc shares the PDF's deterministic name, without the extension. */
export function googleDocName(draft: NamedReport): string {
  // Drive accepts most characters; control characters and path separators are removed and whitespace collapsed.
  const name = driveClientName(draft.client.name);
  if (reportTypeOf(draft) === "weekly") return `${name} - Weekly Report - ${weeklyFileLabel(requirePeriod(draft).startDate, requirePeriod(draft).endDate)}`;
  return `${name} - ${driveMonthFolderName(draft.reportMonth.month)} ${draft.reportMonth.year}`;
}

/** "Dec 7-13 2026"; across months "Nov 30-Dec 6 2026"; across years "Dec 28 2026-Jan 3 2027". */
export function weeklyFileLabel(startDate: string, endDate: string): string {
  const part = (iso: string) => ({ month: new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`)), day: Number(iso.slice(8, 10)), year: iso.slice(0, 4) });
  const from = part(startDate); const to = part(endDate);
  if (from.year !== to.year) return `${from.month} ${from.day} ${from.year}-${to.month} ${to.day} ${to.year}`;
  return from.month === to.month ? `${from.month} ${from.day}-${to.day} ${to.year}` : `${from.month} ${from.day}-${to.month} ${to.day} ${to.year}`;
}

/** "2026-12-07 to 2026-12-13": a clear, sortable date-range folder name (never "Week 49"). */
export function weeklyPeriodFolderName(startDate: string, endDate: string): string { return `${startDate} to ${endDate}`; }

/** ROOT / Weekly / <start year> / <start> to <end> / <client>. Monthly folders are never touched or moved. */
export function weeklyDriveFolderPath(draft: Pick<ReportDraft, "client"> & Partial<Pick<ReportDraft, "period">>): string[] {
  const period = requirePeriod(draft);
  return [WEEKLY_ROOT_FOLDER, period.startDate.slice(0, 4), weeklyPeriodFolderName(period.startDate, period.endDate), driveClientName(draft.client.name)];
}
export const WEEKLY_ROOT_FOLDER = "Weekly";
function requirePeriod(draft: Partial<Pick<ReportDraft, "period">>): ReportDraft["period"] {
  if (!draft.period) throw new Error("A weekly report name needs its exact period.");
  return draft.period;
}

function quote(value: string): string { return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`; }

/**
 * Bounded retry for Google APIs: 429, 500, 502, 503, 504, network failures, and Drive's rate-limit 403s are retried with
 * exponential backoff and full jitter, honouring Retry-After; every other status (400, 401, other 403s, 404…) fails at
 * once. Retries never run forever: at most `maxRetries` after the first attempt.
 */
export interface GoogleApiRetryPolicy {
  maxRetries: number; baseDelayMs: number; maxDelayMs: number; maxRetryAfterMs: number;
  sleep: (ms: number) => Promise<void>; random: () => number;
}
export const DEFAULT_GOOGLE_RETRY: GoogleApiRetryPolicy = {
  maxRetries: 4, baseDelayMs: 500, maxDelayMs: 8_000, maxRetryAfterMs: 30_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random: Math.random,
};
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
/** Retry-After as seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export class GoogleDrivePdfDelivery implements PdfDriveDelivery, ReportGoogleDocSync {
  private readonly retry: GoogleApiRetryPolicy;
  /** Folder creation for the same parent and name is serialized in this process; see ensureFolder. */
  private readonly folderLocks = new KeyedMutex();
  private token: { value: string; expiresAt: number } | null = null;
  private tokenRefresh: Promise<string> | null = null;
  /** Retries performed (observability and load tests). */
  retryCount = 0;
  constructor(private readonly config: GoogleDriveOAuthConfig, private readonly fetchImpl: typeof fetch = fetch, private readonly now: () => Date = () => new Date(), retry: Partial<GoogleApiRetryPolicy> = {}) {
    this.retry = { ...DEFAULT_GOOGLE_RETRY, ...retry };
  }

  async deliver(input: PdfDriveDeliveryInput): Promise<PdfDriveDeliveryResult> {
    const token = await this.accessToken();
    const monthId = input.folderPath ? await this.pathFolder(token, input.folderPath) : await this.monthFolder(token, input.year, input.month);
    const folderLabel = input.folderPath ? `"${input.folderPath.join(" / ")}"` : `${driveMonthFolderName(input.month)}`;
    const weeklyMarker = input.weekly ? tentionWeeklyMarker(input.weekly.clientId, input.weekly.periodStart, input.weekly.periodEnd, this.now().toISOString()) : null;

    const existing = await this.settledChildren(token, monthId, input.fileName, `mimeType = '${PDF}'`);
    if (existing.length > 1) throw new DriveDeliveryError("DRIVE_DUPLICATE_FILES", `The ${folderLabel} folder already holds ${existing.length} copies of "${input.fileName}"; resolve them in Drive before retrying.`);
    let fileId: string; let action: "created" | "updated";
    if (existing[0]) {
      fileId = existing[0].id; action = "updated";
      if (weeklyMarker) {
        // A weekly PDF is replaced only when Tention's own marker proves it is this client's PDF for this exact week.
        const current = await this.request<{ appProperties?: Record<string, string>; webViewLink?: string }>(token, `${API}/files/${encodeURIComponent(fileId)}?${ALL_DRIVES}&fields=appProperties,webViewLink`);
        const props = current.appProperties ?? {};
        if (props.tentionManaged !== "true" || props.tentionClientId !== weeklyMarker.tentionClientId || props.tentionReportType !== "weekly" || props.tentionReportPeriod !== weeklyMarker.tentionReportPeriod) {
          throw new DriveDeliveryError("DRIVE_FILE_NOT_TENTION_MANAGED", `Existing PDF "${input.fileName}" was not created by Tention for this client and week; it was not overwritten.`, { docId: fileId, webViewLink: current.webViewLink ?? null, folderId: monthId });
        }
      }
      await this.request(token, `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&${ALL_DRIVES}&fields=id`, { method: "PATCH", headers: { "content-type": PDF }, body: new Uint8Array(input.bytes) });
    } else {
      const boundary = `tention-${crypto.randomUUID()}`;
      const metadata = JSON.stringify({ name: input.fileName, mimeType: PDF, parents: [monthId], ...(weeklyMarker ? { appProperties: weeklyMarker } : {}) });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\ncontent-type: ${PDF}\r\n\r\n`),
        input.bytes, Buffer.from(`\r\n--${boundary}--`),
      ]);
      const created = await this.request<{ id: string }>(token, `${UPLOAD}/files?uploadType=multipart&${ALL_DRIVES}&fields=id`, { method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body: new Uint8Array(body) });
      fileId = created.id; action = "created";
      // Another request (another process, or a retried create) may have created the same file at the same moment: keep
      // the deterministic winner, trash our own copy, and write these bytes into the winner, so one PDF remains.
      const winner = await this.converge(token, monthId, input.fileName, `mimeType = '${PDF}'`, fileId);
      if (winner !== fileId) {
        if (weeklyMarker) {
          const current = await this.request<{ appProperties?: Record<string, string>; webViewLink?: string }>(token, `${API}/files/${encodeURIComponent(winner)}?${ALL_DRIVES}&fields=appProperties,webViewLink`);
          const props = current.appProperties ?? {};
          if (props.tentionManaged !== "true" || props.tentionClientId !== weeklyMarker.tentionClientId || props.tentionReportType !== "weekly" || props.tentionReportPeriod !== weeklyMarker.tentionReportPeriod) {
            throw new DriveDeliveryError("DRIVE_FILE_NOT_TENTION_MANAGED", `Existing PDF "${input.fileName}" was not created by Tention for this client and week; it was not overwritten.`, { docId: winner, webViewLink: current.webViewLink ?? null, folderId: monthId });
          }
        }
        await this.request(token, `${UPLOAD}/files/${encodeURIComponent(winner)}?uploadType=media&${ALL_DRIVES}&fields=id`, { method: "PATCH", headers: { "content-type": PDF }, body: new Uint8Array(input.bytes) });
        fileId = winner; action = "updated";
      }
    }

    // Read back: the right name, a PDF, in the month folder, of the uploaded size, and the only copy.
    const file = await this.request<{ name: string; mimeType: string; parents?: string[]; size?: string; webViewLink?: string }>(token,
      `${API}/files/${encodeURIComponent(fileId)}?${ALL_DRIVES}&fields=name,mimeType,parents,size,webViewLink`);
    const copies = await this.settledChildren(token, monthId, input.fileName, `mimeType = '${PDF}'`);
    if (file.name !== input.fileName || file.mimeType !== PDF || !file.parents?.includes(monthId) || Number(file.size) !== input.bytes.byteLength || copies.length !== 1) {
      throw new DriveDeliveryError("DRIVE_UPLOAD_UNVERIFIED", "The uploaded Drive file could not be verified after upload.");
    }
    return { fileId, folderId: monthId, webViewLink: file.webViewLink ?? null, action };
  }

  async syncGoogleDoc(input: GoogleDocSyncInput): Promise<GoogleDocSyncResult> {
    const token = await this.accessToken();
    const monthId = input.folderPath ? await this.pathFolder(token, input.folderPath) : await this.monthFolder(token, input.year, input.month);
    const folderLabel = input.folderPath ? `"${input.folderPath.join(" / ")}"` : driveMonthFolderName(input.month);
    const existing = await this.settledChildren(token, monthId, input.name, `mimeType = '${GOOGLE_DOC}'`);
    if (existing.length > 1) throw new DriveDeliveryError("GOOGLE_DOC_DUPLICATES", `The ${folderLabel} folder already holds ${existing.length} Docs named "${input.name}"; resolve them in Drive before retrying.`);
    const boundary = `tention-${crypto.randomUUID()}`;
    const multipart = (metadata: object) => new Uint8Array(Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\ncontent-type: text/html; charset=UTF-8\r\n\r\n`),
      Buffer.from(input.html, "utf8"), Buffer.from(`\r\n--${boundary}--`),
    ]));
    const headers = { "content-type": `multipart/related; boundary=${boundary}` };
    let docId: string; let action: "created" | "updated"; let managedBy: GoogleDocSyncResult["managedBy"];
    const marker = input.clientId ? (input.weekly ? tentionWeeklyMarker(input.clientId, input.weekly.periodStart, input.weekly.periodEnd, this.now().toISOString()) : tentionMarker(input.clientId, input.year, input.month, this.now().toISOString())) : null;
    if (existing[0]) {
      docId = existing[0].id;
      const current = await this.request<{ name?: string; mimeType?: string; parents?: string[]; version?: string; modifiedTime?: string; webViewLink?: string; appProperties?: Record<string, string> }>(token,
        `${API}/files/${encodeURIComponent(docId)}?${ALL_DRIVES}&fields=name,mimeType,parents,version,modifiedTime,webViewLink,appProperties`);
      const found = { docId, webViewLink: current.webViewLink ?? null, folderId: monthId };
      const byRecord = input.expected?.docId === docId;
      const props = current.appProperties ?? {};
      const byMarker = Boolean(input.clientId) && props.tentionManaged === "true" && props.tentionClientId === input.clientId && (input.weekly
        ? props.tentionReportType === "weekly" && props.tentionReportPeriod === marker?.tentionReportPeriod
        : props.tentionReportMonth === marker?.tentionReportMonth && props.tentionReportType === undefined);
      const adopting = Boolean(input.adoptDocId) && input.adoptDocId === docId;
      if (input.adoptDocId && !adopting) throw new DriveDeliveryError("GOOGLE_DOC_ADOPTION_REFUSED", `The Doc chosen for adoption is not the one named "${input.name}" in the ${folderLabel} folder; nothing was changed.`, found);
      if (adopting && (current.name !== input.name || current.mimeType !== GOOGLE_DOC || !current.parents?.includes(monthId))) {
        throw new DriveDeliveryError("GOOGLE_DOC_ADOPTION_REFUSED", `Only the native Google Doc named "${input.name}" in the ${folderLabel} folder can be adopted; nothing was changed.`, found);
      }
      if (!input.force && !adopting) {
        if (!byRecord && !byMarker) throw new DriveDeliveryError("GOOGLE_DOC_NOT_TENTION_MANAGED", `Existing Google Doc "${input.name}" found but not verified as Tention-managed; it was not overwritten.`, found);
        // Only a real modification counts as an edit: modifiedTime changes for edits, while `version` also moves for
        // Drive's invisible processing. Without any recorded time, fail closed on the version as before.
        const edited = byRecord
          ? input.expected!.modifiedTime ? current.modifiedTime !== input.expected!.modifiedTime
            : input.expected!.writtenAt && current.modifiedTime ? Date.parse(current.modifiedTime) > Date.parse(input.expected!.writtenAt)
              : current.version !== input.expected!.version
          // Recognised by its marker only (e.g. the report was created again): edited if modified after Tention's write.
          : !current.modifiedTime || !props.tentionWrittenAt || Date.parse(current.modifiedTime) > Date.parse(props.tentionWrittenAt) + MARKER_TOLERANCE_MS;
        if (edited) throw new DriveDeliveryError("GOOGLE_DOC_EDITED_IN_DRIVE", `"${input.name}" was edited in Google Drive after Tention last wrote it; it was not overwritten.`, found);
      }
      // Re-importing HTML into the existing Doc replaces its content and keeps its file ID, link, and sharing; the marker
      // is written in the same request.
      await this.request(token, `${UPLOAD}/files/${encodeURIComponent(docId)}?uploadType=multipart&${ALL_DRIVES}&fields=id`, { method: "PATCH", headers, body: multipart(marker ? { appProperties: marker } : {}) });
      action = "updated"; managedBy = adopting ? "adopted" : byRecord ? "record" : byMarker ? "marker" : "record";
    } else {
      const created = await this.request<{ id: string }>(token, `${UPLOAD}/files?uploadType=multipart&${ALL_DRIVES}&fields=id`, { method: "POST", headers, body: multipart({ name: input.name, mimeType: GOOGLE_DOC, parents: [monthId], ...(marker ? { appProperties: marker } : {}) }) });
      docId = created.id; action = "created"; managedBy = "created";
      // Same rule as the PDF: one Doc remains when two requests created it at the same moment (both wrote this report).
      docId = await this.converge(token, monthId, input.name, `mimeType = '${GOOGLE_DOC}'`, docId);
    }
    // Read back: a native, editable Google Doc with the right name in the month folder, and the only one.
    const doc = await this.request<{ name: string; mimeType: string; parents?: string[]; version?: string; modifiedTime?: string; webViewLink?: string; capabilities?: { canEdit?: boolean }; appProperties?: Record<string, string> }>(token,
      `${API}/files/${encodeURIComponent(docId)}?${ALL_DRIVES}&fields=name,mimeType,parents,version,modifiedTime,webViewLink,capabilities(canEdit),appProperties`);
    const copies = await this.settledChildren(token, monthId, input.name, `mimeType = '${GOOGLE_DOC}'`);
    const markerStored = !marker || (doc.appProperties?.tentionManaged === "true" && doc.appProperties.tentionClientId === marker.tentionClientId && (input.weekly
      ? doc.appProperties.tentionReportPeriod === marker.tentionReportPeriod && doc.appProperties.tentionReportType === "weekly"
      : doc.appProperties.tentionReportMonth === marker.tentionReportMonth));
    if (doc.name !== input.name || doc.mimeType !== GOOGLE_DOC || !doc.parents?.includes(monthId) || !doc.capabilities?.canEdit || !doc.version || copies.length !== 1 || !markerStored) {
      throw new DriveDeliveryError("GOOGLE_DOC_UNVERIFIED", "The Google Doc could not be verified after writing it.");
    }
    return { docId, folderId: monthId, webViewLink: doc.webViewLink ?? null, version: doc.version, modifiedTime: doc.modifiedTime ?? null, action, managedBy };
  }

  /** ROOT / <year> / <Month>, found or created deterministically from the report month. */
  private async monthFolder(token: string, year: number, month: number): Promise<string> {
    const root = await this.request<{ mimeType?: string; capabilities?: { canAddChildren?: boolean } }>(token,
      `${API}/files/${encodeURIComponent(this.config.rootFolderId)}?${ALL_DRIVES}&fields=mimeType,capabilities(canAddChildren)`);
    if (root.mimeType !== FOLDER || !root.capabilities?.canAddChildren) throw new DriveDeliveryError("DRIVE_ROOT_NOT_WRITABLE", "The configured Google Drive root folder is not a writable folder.");
    const yearId = await this.ensureFolder(token, this.config.rootFolderId, String(year));
    return this.ensureFolder(token, yearId, driveMonthFolderName(month));
  }

  /** ROOT / each named folder in turn, found or created deterministically (weekly reports). */
  private async pathFolder(token: string, path: readonly string[]): Promise<string> {
    if (!path.length || path.some((name) => !name.trim())) throw new DriveDeliveryError("DRIVE_FOLDER_PATH_INVALID", "The Drive folder path is empty.");
    const root = await this.request<{ mimeType?: string; capabilities?: { canAddChildren?: boolean } }>(token,
      `${API}/files/${encodeURIComponent(this.config.rootFolderId)}?${ALL_DRIVES}&fields=mimeType,capabilities(canAddChildren)`);
    if (root.mimeType !== FOLDER || !root.capabilities?.canAddChildren) throw new DriveDeliveryError("DRIVE_ROOT_NOT_WRITABLE", "The configured Google Drive root folder is not a writable folder.");
    let parent = this.config.rootFolderId;
    for (const name of path) parent = await this.ensureFolder(token, parent, name);
    return parent;
  }

  /**
   * Year/month/week folders are shared by every client's report, so two teammates' deliveries often need the same
   * folder at once. In this process they are serialized per (parent, name); across processes a concurrent duplicate is
   * resolved by converge() (the earliest folder wins; the just-created empty loser is trashed).
   */
  private ensureFolder(token: string, parentId: string, name: string): Promise<string> {
    return this.folderLocks.runExclusive(`${parentId}\u0000${name}`, async () => {
      const existing = await this.settledChildren(token, parentId, name, `mimeType = '${FOLDER}'`);
      if (existing.length > 1) throw new DriveDeliveryError("DRIVE_DUPLICATE_FOLDERS", `Drive holds ${existing.length} folders named "${name}" in the same place; resolve them before retrying.`);
      if (existing[0]) return existing[0].id;
      const created = await this.request<{ id: string }>(token, `${API}/files?${ALL_DRIVES}&fields=id`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }) });
      return this.converge(token, parentId, name, `mimeType = '${FOLDER}'`, created.id);
    });
  }

  /**
   * After creating `ownId`: when the parent now holds several same-named items, the deterministic winner (earliest
   * createdTime, then lowest id) is kept by every racing request alike; a request whose own item lost trashes it (it was
   * created moments ago by this request, never someone else's file) and continues with the winner.
   */
  private async converge(token: string, parentId: string, name: string, typeClause: string, ownId: string): Promise<string> {
    const items = await this.children(token, parentId, name, typeClause);
    if (items.length <= 1) return ownId;
    const winner = [...items].sort((left, right) => (left.createdTime ?? "").localeCompare(right.createdTime ?? "") || left.id.localeCompare(right.id))[0]!.id;
    if (winner !== ownId && items.some(({ id }) => id === ownId)) {
      await this.request(token, `${API}/files/${encodeURIComponent(ownId)}?${ALL_DRIVES}&fields=id`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ trashed: true }) });
    }
    return winner;
  }

  /** The read-back copy count, allowing a racing request a moment to trash its losing duplicate (see converge). */
  private async settledChildren(token: string, parentId: string, name: string, typeClause: string): Promise<Array<{ id: string; createdTime?: string }>> {
    let items = await this.children(token, parentId, name, typeClause);
    for (let attempt = 0; items.length > 1 && attempt < 5; attempt += 1) {
      await this.retry.sleep(300 * (attempt + 1));
      items = await this.children(token, parentId, name, typeClause);
    }
    return items;
  }

  private async children(token: string, parentId: string, name: string, typeClause: string): Promise<Array<{ id: string; createdTime?: string }>> {
    const q = `${quote(parentId)} in parents and name = ${quote(name)} and ${typeClause} and trashed = false`;
    const result = await this.request<{ files: Array<{ id: string; createdTime?: string }> }>(token, `${API}/files?${ALL_DRIVES}&includeItemsFromAllDrives=true&corpora=allDrives&fields=files(id,createdTime)&q=${encodeURIComponent(q)}`);
    return result.files ?? [];
  }

  /**
   * One cached access token for every concurrent delivery (refreshed a minute before it expires; concurrent refreshes
   * share one request), instead of one OAuth refresh per Drive operation.
   */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    this.tokenRefresh ??= this.refreshAccessToken().finally(() => { this.tokenRefresh = null; });
    return this.tokenRefresh;
  }

  private async refreshAccessToken(): Promise<string> {
    const response = await this.send("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret, refresh_token: this.config.refreshToken, grant_type: "refresh_token" }),
    }, "Google");
    const body = await response.json().catch(() => ({})) as { access_token?: string; error?: string; expires_in?: number };
    if (!response.ok || !body.access_token) throw new DriveDeliveryError(response.status === 429 ? "DRIVE_RATE_LIMITED" : "DRIVE_AUTH_FAILED", `Google Drive authorization failed (${body.error ?? response.status}).`);
    const lifetimeMs = (typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600) * 1000;
    this.token = { value: body.access_token, expiresAt: Date.now() + Math.max(0, lifetimeMs - 60_000) };
    return body.access_token;
  }

  private async request<T = unknown>(token: string, url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.send(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` } }, "Google Drive");
    const body = await response.json().catch(() => ({})) as { error?: { message?: string } };
    if (!response.ok) throw new DriveDeliveryError(response.status === 429 ? "DRIVE_RATE_LIMITED" : "DRIVE_REQUEST_FAILED", `Google Drive request failed (${response.status}${body.error?.message ? `: ${body.error.message.slice(0, 160)}` : ""}).`);
    return body as T;
  }

  /** fetch with the bounded retry policy; returns the final response (ok or not) or throws DRIVE_UNREACHABLE. */
  private async send(url: string, init: RequestInit, service: string): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response | null = null;
      try { response = await this.fetchImpl(url, init); }
      catch {
        if (attempt >= this.retry.maxRetries) throw new DriveDeliveryError("DRIVE_UNREACHABLE", `${service} could not be reached.`);
      }
      if (response && !(await this.isRetryable(response))) return response;
      if (response && attempt >= this.retry.maxRetries) return response;
      const exponential = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** attempt);
      const advised = response ? retryAfterMs(response.headers.get("retry-after")) : null;
      const delay = advised !== null ? Math.min(advised, this.retry.maxRetryAfterMs) : Math.round(this.retry.random() * exponential);
      this.retryCount += 1;
      await this.retry.sleep(delay);
    }
  }

  private async isRetryable(response: Response): Promise<boolean> {
    if (RETRYABLE_STATUSES.has(response.status)) return true;
    if (response.status !== 403) return false;
    // Drive reports per-user rate limits as 403 rateLimitExceeded / userRateLimitExceeded; other 403s are permanent.
    const body = await response.clone().json().catch(() => ({})) as { error?: { errors?: Array<{ reason?: string }> } };
    return Boolean(body.error?.errors?.some(({ reason }) => reason && RATE_LIMIT_REASONS.has(reason)));
  }
}

const DRIVE_KEYS = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_REFRESH_TOKEN", "GOOGLE_DRIVE_ROOT_FOLDER_ID"] as const;

/**
 * Drive delivery is enabled only when all four Google settings exist. They come from the process environment, or —
 * for local development — from the repository .env (only these four keys are read from it; nothing else changes).
 */
export function createConfiguredPdfDriveDelivery(environment: NodeJS.ProcessEnv, envFile?: string): GoogleDrivePdfDelivery | null {
  const fromFile: Record<string, string> = {};
  if (envFile && existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const match = line.match(/^[ \t]*(?:export[ \t]+)?([A-Z0-9_]+)=(.*)$/);
      if (match && (DRIVE_KEYS as readonly string[]).includes(match[1]!)) fromFile[match[1]!] = match[2]!.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    }
  }
  const value = (key: typeof DRIVE_KEYS[number]) => environment[key]?.trim() || fromFile[key] || "";
  if (DRIVE_KEYS.some((key) => !value(key))) return null;
  return new GoogleDrivePdfDelivery({ clientId: value("GOOGLE_OAUTH_CLIENT_ID"), clientSecret: value("GOOGLE_OAUTH_CLIENT_SECRET"), refreshToken: value("GOOGLE_OAUTH_REFRESH_TOKEN"), rootFolderId: value("GOOGLE_DRIVE_ROOT_FOLDER_ID") }, fetch, () => new Date(), {
    maxRetries: positiveIntegerSetting(environment, "GOOGLE_API_MAX_RETRIES", DEFAULT_GOOGLE_RETRY.maxRetries),
    baseDelayMs: positiveIntegerSetting(environment, "GOOGLE_API_RETRY_BASE_MS", DEFAULT_GOOGLE_RETRY.baseDelayMs),
    maxDelayMs: positiveIntegerSetting(environment, "GOOGLE_API_RETRY_MAX_MS", DEFAULT_GOOGLE_RETRY.maxDelayMs),
  });
}

/** Delivers one canonical artifact and records the outcome on it. Never throws for a Drive failure. */
export async function deliverArtifactToDrive(
  repository: ReportDraftRepository, delivery: PdfDriveDelivery, draft: ReportDraft, artifact: ReportPdfArtifact, bytes: Buffer, now: () => Date,
): Promise<ReportPdfArtifact> {
  const fileName = driveFileName(draft);
  const attemptedAt = now().toISOString();
  let record: ReportPdfDriveDelivery;
  try {
    const result = await delivery.deliver(reportTypeOf(draft) === "weekly"
      ? { year: draft.reportMonth.year, month: draft.reportMonth.month, fileName, bytes, folderPath: weeklyDriveFolderPath(draft), weekly: { clientId: draft.client.id, periodStart: draft.period.startDate, periodEnd: draft.period.endDate } }
      : { year: draft.reportMonth.year, month: draft.reportMonth.month, fileName, bytes });
    record = { driveUploadStatus: "uploaded", driveFileName: fileName, driveFileId: result.fileId, driveFolderId: result.folderId, driveWebViewLink: result.webViewLink, driveUploadedAt: now().toISOString(), driveUploadAction: result.action, driveErrorCode: null, driveAttemptedAt: attemptedAt };
  } catch (error) {
    const code = error instanceof DriveDeliveryError ? error.code : "DRIVE_UPLOAD_FAILED";
    record = { driveUploadStatus: "failed", driveFileName: fileName, driveFileId: null, driveFolderId: null, driveWebViewLink: null, driveUploadedAt: null, driveUploadAction: null, driveErrorCode: code, driveAttemptedAt: attemptedAt };
  }
  return repository.saveArtifactDriveDelivery(draft.id, artifact.id, record);
}

/**
 * Writes the editable Google Doc for one canonical artifact (same approved report model as its PDF) and records the
 * outcome on that artifact. The last Doc Tention wrote for this report is the only one it updates without force.
 * Never throws for a Drive failure.
 */
export async function syncArtifactGoogleDoc(
  repository: ReportDraftRepository, sync: ReportGoogleDocSync, draft: ReportDraft, artifact: ReportPdfArtifact, html: string, now: () => Date, force = false, adoptDocId: string | null = null,
): Promise<ReportPdfArtifact> {
  const name = googleDocName(draft);
  const attemptedAt = now().toISOString();
  const previous = (await repository.listArtifacts(draft.id))
    .map(({ googleDoc }) => googleDoc)
    // A failed attempt keeps the last successfully written Doc identity and version, so either status carries it.
    .filter((doc): doc is ReportGoogleDoc => doc?.googleDocName === name && Boolean(doc.googleDocId && doc.googleDocVersion && doc.googleDocUpdatedAt))
    .sort((left, right) => right.googleDocUpdatedAt!.localeCompare(left.googleDocUpdatedAt!))[0];
  let record: ReportGoogleDoc;
  try {
    const result = await sync.syncGoogleDoc({ year: draft.reportMonth.year, month: draft.reportMonth.month, name, html, expected: previous ? { docId: previous.googleDocId!, version: previous.googleDocVersion!, modifiedTime: previous.googleDocModifiedTime ?? null, writtenAt: previous.googleDocUpdatedAt } : null, force, clientId: draft.client.id, adoptDocId,
      ...(reportTypeOf(draft) === "weekly" ? { folderPath: weeklyDriveFolderPath(draft), weekly: { periodStart: draft.period.startDate, periodEnd: draft.period.endDate } } : {}) });
    record = { googleDocStatus: "synced", googleDocName: name, googleDocId: result.docId, googleDocFolderId: result.folderId, googleDocWebViewLink: result.webViewLink, googleDocUpdatedAt: now().toISOString(), googleDocVersion: result.version, googleDocModifiedTime: result.modifiedTime, googleDocManagedBy: result.managedBy, googleDocCandidateId: null, googleDocCandidateWebViewLink: null, googleDocAction: result.action, googleDocErrorCode: null, googleDocAttemptedAt: attemptedAt };
  } catch (error) {
    const code = error instanceof DriveDeliveryError ? error.code : "GOOGLE_DOC_FAILED";
    const found = error instanceof DriveDeliveryError ? error.details : {};
    // A Doc found but not proven Tention's is never recorded as this report's Doc; it is offered to open and adopt.
    const candidate = code === "GOOGLE_DOC_NOT_TENTION_MANAGED" && found.docId ? { googleDocCandidateId: found.docId, googleDocCandidateWebViewLink: found.webViewLink ?? null } : {};
    record = { ...candidate, googleDocStatus: "failed", googleDocName: name, // A Tention Doc refused only because a person edited it is still this report's Doc: keep it openable.
      googleDocId: previous?.googleDocId ?? (code === "GOOGLE_DOC_EDITED_IN_DRIVE" ? found.docId ?? null : null), googleDocFolderId: previous?.googleDocFolderId ?? found.folderId ?? null,
      googleDocWebViewLink: previous?.googleDocWebViewLink ?? (code === "GOOGLE_DOC_EDITED_IN_DRIVE" ? found.webViewLink ?? null : null), googleDocUpdatedAt: previous?.googleDocUpdatedAt ?? null, googleDocVersion: previous?.googleDocVersion ?? null, googleDocModifiedTime: previous?.googleDocModifiedTime ?? null, googleDocAction: null, googleDocErrorCode: code, googleDocAttemptedAt: attemptedAt };
  }
  return repository.saveArtifactGoogleDoc(draft.id, artifact.id, record);
}
