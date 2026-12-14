import { describe, expect, it } from "vitest";
import { getWeeklyReportPeriod } from "@tention/report-core";
import { campaignPeriodMatchesUrl, parseCampaignPeriodText, visibleCampaignPeriodText } from "./campaigns-capture.js";

/**
 * Weekly reports reuse the monthly capture adapters unchanged: they already enter Klaviyo's Custom range from the
 * report's exact dates and require Klaviyo to paint that exact range back. These cases prove the shared readers accept a
 * seven-day range, including one that crosses a month or a year, and never accept the surrounding month for it.
 */
describe("weekly periods in the shared Klaviyo period readers", () => {
  it.each([
    ["Dec 7 – 13, 2026", "2026-12-07"],
    ["Dec 7 – Dec 13, 2026", "2026-12-07"],
    ["Nov 30 – Dec 6, 2026", "2026-11-30"],
    ["Dec 28, 2026 – Jan 3, 2027", "2026-12-28"],
    ["12/28/2026 – 01/03/2027", "2026-12-28"],
  ])("reads %s as exactly the week starting %s", (text, start) => {
    const week = getWeeklyReportPeriod(start);
    expect(parseCampaignPeriodText(text)).toEqual({ startDate: week.startDate, endDate: week.endDate });
    expect(visibleCampaignPeriodText([text], week)).toBe(true);
  });

  it("never takes the month, the previous week or a rolling range for the week", () => {
    const week = getWeeklyReportPeriod("2026-12-07");
    expect(visibleCampaignPeriodText(["Dec 1 – 31, 2026"], week)).toBe(false);
    expect(visibleCampaignPeriodText(["Nov 30 – Dec 6, 2026"], week)).toBe(false);
    expect(visibleCampaignPeriodText(["Last 7 days"], week)).toBe(false);
    expect(visibleCampaignPeriodText(["Dec 7 – 14, 2026"], week)).toBe(false);
  });

  it("matches the Campaigns listing URL only for the exact week", () => {
    const week = getWeeklyReportPeriod("2026-11-30");
    expect(campaignPeriodMatchesUrl("https://www.klaviyo.com/omnicampaigns?startDate=2026-11-30&endDate=2026-12-06", week)).toBe(true);
    expect(campaignPeriodMatchesUrl("https://www.klaviyo.com/omnicampaigns?startDate=2026-12-01&endDate=2026-12-31", week)).toBe(false);
  });
});
