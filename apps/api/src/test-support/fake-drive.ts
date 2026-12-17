import { vi } from "vitest";

export const ROOT = "root-folder";
export const FOLDER = "application/vnd.google-apps.folder";
export const GOOGLE_DOC = "application/vnd.google-apps.document";

/** Minimal in-memory Google Drive implementing exactly the REST calls the delivery makes. */
export class FakeDrive {
  files = new Map<string, { id: string; name: string; mimeType: string; parents: string[]; size: number; version: number; modifiedTime: string; createdTime?: string; trashed?: boolean; html?: string; appProperties?: Record<string, string> }>([[ROOT, { id: ROOT, name: "Root", mimeType: FOLDER, parents: [], size: 0, version: 1, modifiedTime: "2026-11-01T00:00:00.000Z" }]]);
  failAuth = false; rootWritable = true; private next = 0; private clock = Date.parse("2026-11-05T06:00:00.000Z");
  /** Drive's modifiedTime moves only for real modifications; `version` also moves for invisible processing. */
  tick() { this.clock += 1_000; return new Date(this.clock).toISOString(); }
  readonly now = () => new Date(this.clock);
  invisibleProcessing(id: string) { this.files.get(id)!.version += 3; }
  editInDrive(id: string) { const file = this.files.get(id)!; file.version += 1; file.modifiedTime = this.tick(); file.html = "<p>edited by a person</p>"; }
  /** Test hooks: responses served before the real ones (e.g. 429 with Retry-After), and a delay per call to interleave races. */
  failures: Array<{ status: number; retryAfter?: string; body?: unknown; match?: (method: string, url: URL) => boolean }> = [];
  latencyMs = 0;
  /** Share of Drive (not OAuth) calls answered with a transient 429, for load tests. */
  rateLimitShare = 0;
  rateLimited = 0;
  readonly fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input)); const method = init.method ?? "GET";
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (this.latencyMs) await new Promise((resolve) => setTimeout(resolve, Math.random() * this.latencyMs));
    if (this.rateLimitShare && url.host !== "oauth2.googleapis.com" && Math.random() < this.rateLimitShare) { this.rateLimited += 1; return json(429, { error: { message: "rate limited" } }); }
    const failure = this.failures.findIndex((item) => !item.match || item.match(method, url));
    if (failure !== -1) {
      const [item] = this.failures.splice(failure, 1);
      return json(item!.status, item!.body ?? { error: { message: "injected" } }, item!.retryAfter ? { "retry-after": item!.retryAfter } : {});
    }
    if (url.host === "oauth2.googleapis.com") return this.failAuth ? json(400, { error: "unauthorized_client" }) : json(200, { access_token: "test-access" });
    const fileId = url.pathname.match(/\/files\/([^/]+)$/)?.[1];
    if (method === "GET" && fileId) {
      const file = this.files.get(decodeURIComponent(fileId));
      if (!file) return json(404, { error: { message: "File not found" } });
      return json(200, { ...file, size: String(file.size), version: String(file.version), webViewLink: `https://drive.google.com/file/d/${file.id}/view`, capabilities: { canAddChildren: file.id !== ROOT || this.rootWritable, canEdit: true } });
    }
    if (method === "GET") {
      const [, parent, name, mimeType] = url.searchParams.get("q")!.match(/^'(.+?)' in parents and name = '(.+?)' and mimeType = '(.+?)' and trashed = false$/)!;
      return json(200, { files: [...this.files.values()].filter((file) => !file.trashed && file.parents.includes(parent!) && file.name === name && file.mimeType === mimeType).map(({ id, createdTime }) => ({ id, createdTime })) });
    }
    if (method === "POST" && url.pathname === "/drive/v3/files") return json(200, { id: this.add(JSON.parse(String(init.body)), 0) });
    if (method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const text = Buffer.from(init.body as Uint8Array).toString("latin1");
      const metadata = JSON.parse(text.split("\r\n\r\n")[1]!.split("\r\n--")[0]!);
      const contentStart = text.indexOf("\r\n\r\n", text.indexOf(metadata.mimeType === GOOGLE_DOC ? "text/html" : "application/pdf\r\n")) + 4;
      const contentEnd = text.lastIndexOf("\r\n--");
      const id = this.add(metadata, contentEnd - contentStart);
      if (metadata.mimeType === GOOGLE_DOC) this.files.get(id)!.html = Buffer.from(init.body as Uint8Array).subarray(contentStart, contentEnd).toString("utf8");
      return json(200, { id });
    }
    if (method === "PATCH" && fileId && url.pathname.startsWith("/drive/v3/") && typeof init.body === "string") {
      const file = this.files.get(fileId)!; const patch = JSON.parse(init.body) as { trashed?: boolean };
      if (patch.trashed) file.trashed = true;
      return json(200, { id: fileId });
    }
    if (method === "PATCH" && fileId) {
      const file = this.files.get(fileId)!; file.version += 1; file.modifiedTime = this.tick();
      if (url.searchParams.get("uploadType") === "multipart") {
        const bytes = Buffer.from(init.body as Uint8Array); const text = bytes.toString("latin1");
        const metadata = JSON.parse(text.split("\r\n\r\n")[1]!.split("\r\n--")[0]!) as { appProperties?: Record<string, string> };
        if (metadata.appProperties) file.appProperties = { ...file.appProperties, ...metadata.appProperties };
        file.html = bytes.subarray(text.indexOf("\r\n\r\n", text.indexOf("text/html")) + 4, text.lastIndexOf("\r\n--")).toString("utf8");
      } else file.size = (init.body as Uint8Array).byteLength;
      return json(200, { id: fileId });
    }
    return json(400, { error: { message: `unexpected ${method} ${url.pathname}` } });
  });
  add(metadata: { name: string; mimeType: string; parents: string[]; appProperties?: Record<string, string> }, size: number): string {
    const id = `id-${++this.next}`; const at = this.tick(); this.files.set(id, { id, ...metadata, size, version: 1, modifiedTime: at, createdTime: at }); return id;
  }
  named(name: string) { return [...this.files.values()].filter((file) => file.name === name && !file.trashed); }
}

