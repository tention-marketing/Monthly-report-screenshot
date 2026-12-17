import { WEEKLY_SUMMARY_LABELS, type WeeklySummary } from "@tention/report-schema";
import type { WeeklyEvidenceImage, WeeklyReportContent } from "./weekly-report-content.js";

/**
 * The weekly report, as an ordered registry of independent sections. Each section owns one responsibility and renders
 * itself for the PDF and for the Google Doc from the same WeeklyReportContent. The weekly renderer only composes them in
 * order: a future section (Deliverability, Key Wins, Risks, …) is one new entry here plus its content, never a rewrite
 * of the renderer, and nothing here depends on the monthly template or its section order.
 *
 * `placement: "header"` renders full width at the top; `"row"` renders as a labelled row (section label on the left,
 * content on the right), the weekly report's two-column concept.
 */
export type WeeklySectionKey = "summary" | "overview" | "topCampaigns" | "topFlows" | "nextWeekPlan";
export interface WeeklySectionDefinition {
  key: WeeklySectionKey;
  /** Shown as the row label ("Top Campaigns"); header sections render their own heading. */
  label: string;
  placement: "header" | "row";
  /** May a tall row continue on the next page between its figures (true), or must it move whole (false)? */
  breakable: boolean;
  pdf(content: WeeklyReportContent): string;
  doc(content: WeeklyReportContent, image: DocImageRenderer): string;
}
export type DocImageRenderer = (image: WeeklyEvidenceImage, alt: string) => string;

const summaryRows = (summary: WeeklySummary | null): Array<{ key: keyof typeof WEEKLY_SUMMARY_LABELS; value: string | null }> => [
  { key: "totalRevenue", value: summary?.totalRevenue.formatted ?? null },
  { key: "totalAttributedRevenue", value: summary?.totalAttributedRevenue.formatted ?? null },
  { key: "emailAttributedRevenue", value: summary?.emailAttributedRevenue.formatted ?? null },
  { key: "campaignRevenuePercentage", value: summary?.campaignRevenuePercentage.formatted ?? null },
  { key: "flowRevenuePercentage", value: summary?.flowRevenuePercentage.formatted ?? null },
];

/** 1. Weekly Summary: the report title, the brand, and the verified summary values. Unverified values are never printed. */
const summarySection: WeeklySectionDefinition = {
  key: "summary", label: "Weekly Summary", placement: "header", breakable: false,
  pdf: (content) => {
    const summary = content.summary.ok ? content.summary.summary : null;
    const rows = summaryRows(summary).map(({ key, value }) => `<div class="summary-line${value === null ? " unverified" : ""}" data-summary-field="${key}"><dt>${escape(WEEKLY_SUMMARY_LABELS[key])}:</dt><dd>${escape(value ?? "Not verified")}</dd></div>`).join("");
    return `<header class="weekly-header" data-weekly-section="summary"><h1>${escape(content.title)}</h1>`
      + `<dl class="weekly-summary" data-summary="${summary ? "verified" : "unverified"}"><div class="summary-line brand" data-summary-field="brandName"><dt>${WEEKLY_SUMMARY_LABELS.brandName}:</dt><dd>${escape(content.brandName)}</dd></div>${rows}</dl></header>`;
  },
  doc: (content) => {
    const summary = content.summary.ok ? content.summary.summary : null;
    return `<h1>${escape(content.title)}</h1><p><b>${WEEKLY_SUMMARY_LABELS.brandName}: ${escape(content.brandName)}</b></p>`
      + summaryRows(summary).map(({ key, value }) => `<p><b>${escape(WEEKLY_SUMMARY_LABELS[key])}:</b> ${escape(value ?? "Not verified")}</p>`).join("");
  },
};

/** 2. Overview: Klaviyo's Business performance summary for the previous week, then the current week. */
const overviewSection: WeeklySectionDefinition = {
  key: "overview", label: "Overview", placement: "row", breakable: true,
  pdf: (content) => figure("Previous Week", content.overview.previous, "overview") + figure("Current Week", content.overview.current, "overview"),
  doc: (content, image) => `<p><b>Previous Week</b> · ${escape(content.overview.previous.periodLabel)}</p>${image(content.overview.previous, "Business performance summary, previous week")}`
    + `<p><b>Current Week</b> · ${escape(content.overview.current.periodLabel)}</p>${image(content.overview.current, "Business performance summary, current week")}`,
};

/** 3. Top Campaigns: the current week's Campaigns list, Placed Order descending. */
const topCampaignsSection: WeeklySectionDefinition = {
  key: "topCampaigns", label: "Top Campaigns", placement: "row", breakable: false,
  pdf: (content) => figure(null, content.topCampaigns, "campaigns"),
  doc: (content, image) => image(content.topCampaigns, "Top campaigns"),
};

/** 4. Top Flows: Klaviyo Home's Top performing flows for the current week. */
const topFlowsSection: WeeklySectionDefinition = {
  key: "topFlows", label: "Top Flows", placement: "row", breakable: false,
  pdf: (content) => figure(null, content.topFlows, "flows"),
  doc: (content, image) => image(content.topFlows, "Top performing flows"),
};

/** 5. Next week's Plan: the account manager's text, or a clean empty area. Optional; never blocks generation. */
const nextWeekPlanSection: WeeklySectionDefinition = {
  key: "nextWeekPlan", label: "Next week's Plan:", placement: "row", breakable: false,
  pdf: (content) => content.nextWeekPlan
    ? `<div class="plan" data-plan="provided">${paragraphs(content.nextWeekPlan).map((paragraph) => `<p>${escape(paragraph)}</p>`).join("")}</div>`
    : `<div class="plan plan-empty" data-plan="empty"></div>`,
  doc: (content) => content.nextWeekPlan ? paragraphs(content.nextWeekPlan).map((paragraph) => `<p>${escape(paragraph)}</p>`).join("") : "<p></p>",
};

/** The weekly-v2 report, in order. */
export const WEEKLY_REPORT_SECTIONS_V2: readonly WeeklySectionDefinition[] = [summarySection, overviewSection, topCampaignsSection, topFlowsSection, nextWeekPlanSection];

function figure(label: string | null, image: WeeklyEvidenceImage, kind: string): string {
  const caption = label ? `<figcaption><strong>${escape(label)}</strong><span>${escape(image.periodLabel)}</span></figcaption>` : "";
  return `<figure class="evidence evidence-${kind}" data-evidence="${image.screenshotType}" data-period="${image.periodStart}..${image.periodEnd}">${caption}<img src="${image.imageDataUrl}" width="${image.width}" height="${image.height}" alt="${escape(label ?? kind)} · ${escape(image.periodLabel)}" /></figure>`;
}
function paragraphs(text: string): string[] { return text.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean); }
export function escape(value: string): string { return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!); }
