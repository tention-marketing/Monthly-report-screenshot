import { chromium, type Browser } from "playwright";
import { Semaphore, SemaphoreTimeoutError } from "../concurrency.js";
/** Weekly-v2 prints on US Letter portrait; without options the page is A4 landscape (the monthly template's page). */
export interface PdfPageOptions { format: "A4" | "Letter"; landscape: boolean }
export interface PdfRenderer { render(html: string, page?: PdfPageOptions): Promise<Buffer>; close(): Promise<void> }
export type PdfRendererErrorCode = "PDF_RENDER_FAILED" | "PDF_RENDER_QUEUE_TIMEOUT";
export class PdfRendererError extends Error {
  constructor(message: string, readonly code: PdfRendererErrorCode = "PDF_RENDER_FAILED") { super(message); this.name = "PdfRendererError"; }
}

/**
 * One shared Chromium; every render gets its own browser context and page (`browser.newPage()` creates both, and
 * closing the page closes its context), so concurrent renders never share mutable page state. A browser that crashed
 * or disconnected is relaunched on the next render instead of failing every later render.
 */
export class PlaywrightPdfRenderer implements PdfRenderer {
  private browser: Promise<Browser> | null = null;
  constructor(private readonly options: { executablePath?: string; timeoutMs?: number } = {}) {}
  private launch(): Promise<Browser> {
    if (!this.browser) {
      const launching = chromium.launch({ headless: true, ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}) });
      this.browser = launching;
      launching.then((browser) => browser.on("disconnected", () => { if (this.browser === launching) this.browser = null; }), () => { if (this.browser === launching) this.browser = null; });
    }
    return this.browser;
  }
  async render(html: string, pageOptions?: PdfPageOptions): Promise<Buffer> {
    let page: Awaited<ReturnType<Browser["newPage"]>> | null = null;
    const timeout = this.options.timeoutMs ?? 30_000;
    try {
      const browser = await this.launch();
      page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load", timeout });
      return Buffer.from(await page.pdf(pageOptions ? { format: pageOptions.format, landscape: pageOptions.landscape, printBackground: true, preferCSSPageSize: true } : { format: "A4", landscape: true, printBackground: true, margin: { top: "11mm", right: "11mm", bottom: "11mm", left: "11mm" } }));
    }
    catch { throw new PdfRendererError("PDF rendering failed. Verify the configured Chromium runtime is available."); }
    finally { await page?.close().catch(() => undefined); }
  }
  async close(): Promise<void> { if (this.browser) { const browser = await this.browser.catch(() => null); this.browser = null; await browser?.close(); } }
}

/**
 * Bounds simultaneous renders (each Chromium page costs real memory and CPU): at most `concurrency` at once, the rest
 * wait in order for up to `queueTimeoutMs`, then fail with PDF_RENDER_QUEUE_TIMEOUT (retryable) instead of piling up.
 * Requests that do not render are never slowed down.
 */
export class BoundedPdfRenderer implements PdfRenderer {
  private readonly slots: Semaphore;
  constructor(private readonly inner: PdfRenderer, concurrency: number, queueTimeoutMs: number) { this.slots = new Semaphore(concurrency, queueTimeoutMs); }
  async render(html: string, page?: PdfPageOptions): Promise<Buffer> {
    try { return await this.slots.run(() => (page ? this.inner.render(html, page) : this.inner.render(html))); }
    catch (error) {
      if (error instanceof SemaphoreTimeoutError) throw new PdfRendererError("Every PDF renderer is busy; please retry in a moment.", "PDF_RENDER_QUEUE_TIMEOUT");
      throw error;
    }
  }
  get stats() { return this.slots.stats; }
  close(): Promise<void> { return this.inner.close(); }
}
