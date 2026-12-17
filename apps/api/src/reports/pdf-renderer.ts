import { chromium, type Browser } from "playwright";
/** Weekly-v2 prints on US Letter portrait; without options the page is A4 landscape (the monthly template's page). */
export interface PdfPageOptions { format: "A4" | "Letter"; landscape: boolean }
export interface PdfRenderer { render(html: string, page?: PdfPageOptions): Promise<Buffer>; close(): Promise<void> }
export class PdfRendererError extends Error { constructor(message: string) { super(message); this.name = "PdfRendererError"; } }
export class PlaywrightPdfRenderer implements PdfRenderer {
  private browser: Promise<Browser> | null = null;
  constructor(private readonly options: { executablePath?: string; timeoutMs?: number } = {}) {}
  private launch(): Promise<Browser> { return this.browser ??= chromium.launch({ headless: true, ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}) }); }
  async render(html: string, pageOptions?: PdfPageOptions): Promise<Buffer> {
    const browser = await this.launch(); const page = await browser.newPage(); const timeout = this.options.timeoutMs ?? 30_000;
    try { await page.setContent(html, { waitUntil: "load", timeout }); return Buffer.from(await page.pdf(pageOptions ? { format: pageOptions.format, landscape: pageOptions.landscape, printBackground: true, preferCSSPageSize: true } : { format: "A4", landscape: true, printBackground: true, margin: { top: "11mm", right: "11mm", bottom: "11mm", left: "11mm" } })); }
    catch { throw new PdfRendererError("PDF rendering failed. Verify the configured Chromium runtime is available."); }
    finally { await page.close(); }
  }
  async close(): Promise<void> { if (this.browser) { const browser = await this.browser; this.browser = null; await browser.close(); } }
}
