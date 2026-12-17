import type { WeeklyReportContent } from "./weekly-report-content.js";
import { escape, WEEKLY_REPORT_SECTIONS_V2, type WeeklySectionDefinition } from "./weekly-sections.js";

/**
 * WeeklyReportRenderer: composes the weekly section registry into the weekly PDF HTML and the weekly Google Doc HTML.
 * Separate from the monthly renderer; only low-level conventions (escaping, data-URL images) are shared.
 */

/** Weekly PDFs are US Letter portrait, like the weekly reference report. Monthly keeps its own A4 landscape page. */
export const WEEKLY_PDF_PAGE = { format: "Letter", landscape: false } as const;

export function renderWeeklyReportHtml(content: WeeklyReportContent, sections: readonly WeeklySectionDefinition[] = WEEKLY_REPORT_SECTIONS_V2): string {
  const header = sections.filter(({ placement }) => placement === "header").map((section) => section.pdf(content)).join("");
  const rows = sections.filter(({ placement }) => placement === "row").map((section) =>
    `<section class="weekly-row${section.breakable ? " breakable" : ""}" data-weekly-section="${section.key}"><h2 class="weekly-label">${escape(section.label)}</h2><div class="weekly-body">${section.pdf(content)}</div></section>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(content.brandName)} ${escape(content.title)}</title><style>${WEEKLY_CSS}</style></head>`
    + `<body data-report-type="weekly" data-report-layout="${content.templateVersion}">${header}<main class="weekly-table">${rows}</main></body></html>`;
}

/** Google Docs' default page: 6.5in of content at 96 px/in; the content column of the two-column table gets ~4.9in. */
const DOC_IMAGE_WIDTH_PX = 470;

export function renderWeeklyGoogleDocHtml(content: WeeklyReportContent, sections: readonly WeeklySectionDefinition[] = WEEKLY_REPORT_SECTIONS_V2): string {
  const image = (evidence: { imageDataUrl: string; width: number; height: number }, alt: string) => {
    const width = Math.min(evidence.width, DOC_IMAGE_WIDTH_PX);
    return `<p><img src="${evidence.imageDataUrl}" width="${width}" height="${Math.round(evidence.height * (width / evidence.width))}" alt="${escape(alt)}"></p>`;
  };
  const header = sections.filter(({ placement }) => placement === "header").map((section) => section.doc(content, image)).join("");
  const rows = sections.filter(({ placement }) => placement === "row").map((section) =>
    `<tr><td style="width:1.4in;vertical-align:top;padding:6pt"><b>${escape(section.label)}</b></td><td style="vertical-align:top;padding:6pt">${section.doc(content, image)}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(content.brandName)} - ${escape(content.title)}</title></head><body>${header}`
    + `<table border="1" cellpadding="6" style="border-collapse:collapse;width:100%">${rows}</table></body></html>`;
}

const WEEKLY_CSS = `@page{size:letter portrait;margin:0.55in 0.6in}*{box-sizing:border-box}html,body{margin:0;background:#fff}
body{color:#1b232a;font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:10pt;line-height:1.35}
.weekly-header{margin:0 0 16pt}.weekly-header h1{margin:0 0 12pt;font-size:19pt;font-weight:800;letter-spacing:-.01em;line-height:1.15}
.weekly-summary{margin:0;padding:10pt 0 2pt;border-top:2px solid #1b232a}
.summary-line{display:flex;gap:6pt;align-items:baseline;margin:0 0 4pt;font-size:12.5pt}
.summary-line dt{margin:0;font-weight:800}.summary-line dd{margin:0;color:#46525c;font-weight:700;font-variant-numeric:tabular-nums}
.summary-line.brand dd{color:#1b232a;font-weight:800}.summary-line.unverified dd{color:#9a3b2e}
.weekly-table{margin:0}
.weekly-row{display:grid;grid-template-columns:1.35in minmax(0,1fr);border:1px solid #c9d1d8;break-inside:avoid;page-break-inside:avoid;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.weekly-row.breakable{break-inside:auto;page-break-inside:auto}
.weekly-row+.weekly-row{margin-top:-1px}
.weekly-label{margin:0;padding:10pt 10pt;background:#f4f6f8;border-right:1px solid #c9d1d8;font-size:11pt;font-weight:800;line-height:1.25}
.weekly-body{min-width:0;padding:10pt 12pt}
.evidence{margin:0;break-inside:avoid;page-break-inside:avoid}.evidence+.evidence{margin-top:12pt}
.evidence figcaption{display:flex;gap:6pt;align-items:baseline;margin:0 0 4pt;font-size:10.5pt}.evidence figcaption span{color:#5b6670;font-size:9.5pt}
.evidence img{display:block;width:auto;max-width:100%;height:auto;border:1px solid #e1e6ea;border-radius:3pt}
.evidence-overview img{max-height:3.45in}.evidence-campaigns img,.evidence-flows img{max-height:4.4in}
.plan{min-height:1.1in}.plan p{margin:0 0 6pt;font-size:10.5pt;line-height:1.5;white-space:pre-line}.plan p:last-child{margin-bottom:0}`;
