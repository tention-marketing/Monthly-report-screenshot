import { describe, expect, it } from "vitest";
import { buildReportDocumentModel, renderReportHtml, reportRendererFor } from "../report-document.js";
import { renderReportGoogleDocHtml } from "../report-google-doc.js";
import { WEEKLY_REPORT_SECTIONS_V2 } from "./weekly-sections.js";
import { renderWeeklyReportHtml } from "./weekly-report-renderer.js";
import { legacyWeeklyV1Fixture } from "../../test-support/legacy-weekly-v1.js";

describe("Weekly vs Monthly renderer selection", () => {
  it("selects the weekly renderer only for weekly and the monthly renderer only for monthly", () => {
    expect(reportRendererFor("weekly")).toBe("weekly");
    expect(reportRendererFor("monthly")).toBe("monthly");
  });
  it("the weekly section registry is ordered and composable: a new section is one registry entry", () => {
    expect(WEEKLY_REPORT_SECTIONS_V2.map(({ key }) => key)).toEqual(["summary", "overview", "topCampaigns", "topFlows", "nextWeekPlan"]);
    const content = { templateVersion: "tention-weekly-v2", brandName: "B", title: "T", periodLabel: "p", previousPeriodLabel: "q", summary: { ok: false, issues: [] }, nextWeekPlan: null } as never;
    const extra = { key: "nextWeekPlan", label: "Key Wins", placement: "row", breakable: false, pdf: () => "<p>wins</p>", doc: () => "" } as const;
    const html = renderWeeklyReportHtml(content, [WEEKLY_REPORT_SECTIONS_V2[0]!, extra]);
    expect(html).toContain("<h2 class=\"weekly-label\">Key Wins</h2><div class=\"weekly-body\"><p>wins</p></div>");
    // Unverified summary values are never printed as numbers.
    expect(html).toContain("<dd>Not verified</dd>");
  });
  it("a historical weekly-v1 model refuses to render (PDF or Doc) instead of re-rendering in another format", async () => {
    const { report, storage } = await legacyWeeklyV1Fixture();
    const model = await buildReportDocumentModel(report, storage, new Date("2026-12-16T15:00:00Z"));
    expect(model.legacyWeekly).toBe(true);
    expect(() => renderReportHtml(model)).toThrow(/retired weekly-v1/);
    expect(() => renderReportGoogleDocHtml(model)).toThrow(/retired weekly-v1/);
  });
});
