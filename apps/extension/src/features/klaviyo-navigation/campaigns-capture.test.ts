import { describe, expect, it, vi } from "vitest";
import { campaignSendDay, placeYearlessSendDay, parseCampaignMoney, campaignChannel, campaignPeriodMatchesUrl, classifyCampaignStatus, formatCampaignDateInput, parseCampaignRevenue, prepareCampaignsCaptureDocument, rankEligibleCampaigns, TOP_CAMPAIGN_ROW_COUNT, type CampaignRow, visibleCampaignPeriodText } from "./campaigns-capture.js";

const row = (overrides: Partial<CampaignRow> = {}): CampaignRow => ({ name: "Campaign", type: "Email", status: "Sent", sendDate: "Aug 10, 2026", openRate: "42%", clickRate: "2%", placedOrderValue: 1, domOrder: 0, ...overrides });

describe("Campaigns-list Top Campaigns ranking", () => {
  it("formats the exact report calendar month for native and compact Campaigns date inputs", () => {
    expect(formatCampaignDateInput("2026-08-01", { type: "date", value: "", placeholder: "" })).toBe("2026-08-01");
    expect(formatCampaignDateInput("2026-08-31", { type: "text", value: "09/27/2026", placeholder: "MM/DD/YYYY" })).toBe("08/31/2026");
  });
  it("requires both the effective Campaigns URL and visible exact dates, rejecting rolling ranges", () => {
    const period = { startDate: "2026-08-01", endDate: "2026-08-31" };
    expect(campaignPeriodMatchesUrl("https://www.klaviyo.com/omnicampaigns?startDate=2026-08-01&endDate=2026-08-31", period)).toBe(true);
    expect(campaignPeriodMatchesUrl("https://www.klaviyo.com/omnicampaigns?startDate=2026-09-27&endDate=2026-10-27", period)).toBe(false);
    expect(visibleCampaignPeriodText(["Date range Aug 1, 2026 – Aug 31, 2026"], period)).toBe(true);
    expect(visibleCampaignPeriodText(["Date range Last 30 days"], period)).toBe(false);
  });
  it.each([["$16,600.00", 16600], ["$0.00", 0], ["€1,234.50", 1234.5], ["—", null], ["", null]])("parses %s safely", (value, expected) => expect(parseCampaignRevenue(value)).toBe(expected));
  it("includes Sent Email and SMS rows, but excludes Draft, Scheduled, and Cancelled rows", () => {
    const ranked = rankEligibleCampaigns([row({ name: "Email", placedOrderValue: 40 }), row({ name: "SMS", type: "SMS", placedOrderValue: 30 }), row({ name: "Draft", status: "Draft", placedOrderValue: 999 }), row({ name: "Scheduled", status: "Scheduled", placedOrderValue: 999 }), row({ name: "Cancelled", status: "Cancelled", placedOrderValue: 999 })]);
    expect(ranked.map(({ name }) => name)).toEqual(["Email", "SMS"]);
  });
  it("excludes missing metric rows and retains confirmed zero revenue", () => expect(rankEligibleCampaigns([row({ name: "Missing", placedOrderValue: null }), row({ name: "Zero", placedOrderValue: 0 })]).map(({ name }) => name)).toEqual(["Zero"]));
  it("ranks revenue descending", () => expect(rankEligibleCampaigns([row({ name: "Low", placedOrderValue: 2 }), row({ name: "High", placedOrderValue: 20 }), row({ name: "Middle", placedOrderValue: 9 })]).map(({ name }) => name)).toEqual(["High", "Middle", "Low"]));
  it("uses send date descending then stable DOM order as the deterministic tie-break", () => {
    expect(rankEligibleCampaigns([row({ name: "Old", placedOrderValue: 8, sendDate: "Aug 1, 2026", domOrder: 0 }), row({ name: "New second", placedOrderValue: 8, sendDate: "Aug 9, 2026", domOrder: 2 }), row({ name: "New first", placedOrderValue: 8, sendDate: "Aug 9, 2026", domOrder: 1 })]).map(({ name }) => name)).toEqual(["New first", "New second", "Old"]);
  });
  it("ranks the Top 5 campaigns by default, like Top 5 Flows", () => {
    expect(TOP_CAMPAIGN_ROW_COUNT).toBe(5);
  });
  it.each([[7, 5], [5, 5], [4, 4], [2, 2], [1, 1], [0, 0]])("from %i eligible Sent campaigns selects %i without inventing rows", (available, expected) => {
    const sent = Array.from({ length: available }, (_, index) => row({ name: `Campaign ${index}`, placedOrderValue: 100 - index, domOrder: index }));
    // Canceled/Draft/Scheduled campaigns never count toward the five, whatever their position or value.
    const others = ["Canceled", "Draft", "Scheduled"].map((status, index) => row({ name: status, status, placedOrderValue: 1_000 + index, domOrder: available + index }));
    const ranked = rankEligibleCampaigns([...others, ...sent], TOP_CAMPAIGN_ROW_COUNT);
    expect(ranked.map((campaign) => campaign.name)).toEqual(sent.slice(0, expected).map((campaign) => campaign.name));
  });
});

describe("visible Campaigns period proof", () => {
  const august = { startDate: "2026-08-01", endDate: "2026-08-31" };
  it.each(["Date range Aug 1, 2026 – Aug 31, 2026", "08/01/2026 - 08/31/2026", "Aug 1 – Aug 31, 2026"])("accepts the exact range shown as %s", (shown) => expect(visibleCampaignPeriodText([shown], august)).toBe(true));
  it.each(["Last 30 days", "Aug 1, 2026 – Aug 30, 2026", "07/01/2026 - 07/31/2026", "Sep 1 – Sep 30, 2026"])("rejects %s", (shown) => expect(visibleCampaignPeriodText([shown], august)).toBe(false));
});

describe("Top Campaigns Type column", () => {
  it("resolves Email from visible text", () => {
    expect(campaignChannel(["Email"])).toBe("Email");
  });
  it("resolves Email from an accessible icon name, SVG title, or test id", () => {
    expect(campaignChannel(["", "Email campaign"])).toBe("Email");
    expect(campaignChannel([null, "envelope"])).toBe("Email");
    expect(campaignChannel([undefined, "EmailIcon"])).toBe("Email");
  });
  it("resolves SMS from an accessible icon name or SVG title", () => {
    expect(campaignChannel(["", "SMS"])).toBe("SMS");
    expect(campaignChannel(["", "Text message"])).toBe("SMS");
    expect(campaignChannel(["", "icon-sms"])).toBe("SMS");
  });
  it("returns null, never an empty string, when nothing proves exactly one channel", () => {
    expect(campaignChannel([])).toBeNull();
    expect(campaignChannel(["", "  ", null])).toBeNull();
    expect(campaignChannel(["A/B test"])).toBeNull();
    expect(campaignChannel(["Email", "SMS"])).toBeNull();
  });
});

describe("Klaviyo campaign Status classification (Email \"Sent\" and SMS \"N of N sent\")", () => {
  it("1–3, 6, 7. Email Sent and fully sent SMS forms are SENT, tolerating case, whitespace and a repeated label", () => {
    for (const value of ["Sent", "sent", "SENT", "  Sent  ", "Sent\n", "1 of 1 sent", "2 of 2 sent", "12 of 12 Sent", "1  of  1   sent", " 1 of 1 sent ", "Sent Sent", "1 of 1 sent 1 of 1 sent", "1 of 1 sent1 of 1 sent"]) {
      expect(classifyCampaignStatus(value), JSON.stringify(value)).toBe("SENT");
    }
  });
  it("8–12. Draft, Scheduled, Cancelled and partial or zero sends are never SENT", () => {
    expect(classifyCampaignStatus("Draft")).toBe("DRAFT");
    expect(classifyCampaignStatus("Scheduled")).toBe("SCHEDULED");
    expect(classifyCampaignStatus("Cancelled")).toBe("CANCELLED");
    expect(classifyCampaignStatus("Canceled")).toBe("CANCELLED");
    expect(classifyCampaignStatus("0 of 1 sent")).toBe("PARTIALLY_SENT");
    expect(classifyCampaignStatus("1 of 2 sent")).toBe("PARTIALLY_SENT");
    expect(classifyCampaignStatus("0 of 0 sent")).toBe("UNKNOWN");
    expect(classifyCampaignStatus("3 of 2 sent")).toBe("UNKNOWN");
    for (const value of ["Sending", "Preparing to send", "Adding recipients", "Smart sending", "Paused"]) expect(classifyCampaignStatus(value)).not.toBe("SENT");
    // Text merely containing "sent" is not a status.
    for (const value of ["Not sent", "Unsent", "Sent?", "sent to 1", "Resent", "", null, undefined]) expect(classifyCampaignStatus(value), JSON.stringify(value)).not.toBe("SENT");
  });
  it("ranks fully sent SMS campaigns with Email ones; partial sends are not eligible", () => {
    const rows = [
      row({ name: "Email A", status: "Sent", placedOrderValue: 900, domOrder: 0 }),
      row({ name: "BlackFriday_SMS_1127", type: "SMS", status: "1 of 1 sent", placedOrderValue: 1_200, domOrder: 1 }),
      row({ name: "VIP35_Existing", type: "SMS", status: "1 of 1 sent", placedOrderValue: 300, domOrder: 2 }),
      row({ name: "Half SMS", type: "SMS", status: "1 of 2 sent", placedOrderValue: 5_000, domOrder: 3 }),
      row({ name: "Draft", status: "Draft", placedOrderValue: 9_000, domOrder: 4 }),
    ];
    expect(rankEligibleCampaigns(rows, 5).map(({ name }) => name)).toEqual(["BlackFriday_SMS_1127", "Email A", "VIP35_Existing"]);
  });
  it("the copy inside the injected adapter is identical to the exported classifier", () => {
    const body = (source: string, start: number) => { let depth = 0; for (let index = source.indexOf("{", start); index < source.length; index += 1) { if (source[index] === "{") depth += 1; if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1); } return ""; };
    const exported = classifyCampaignStatus.toString();
    const adapter = prepareCampaignsCaptureDocument.toString();
    // The bundler renames the inner copy (classifyCampaignStatus2) to avoid the module-level name.
    const injected = body(adapter, adapter.search(/function classifyCampaignStatus\d*\(/));
    const canonical = (source: string) => source.replace(/classifyCampaignStatus\d*/g, "classifyCampaignStatus").replace(/\s+/g, "");
    expect(injected.length).toBeGreaterThan(100);
    expect(canonical(injected)).toBe(canonical(exported));
  });
});

describe("Placed Order money parsing (parseCampaignMoney)", () => {
  it.each([
    ["$1,293.77", "$1,293.77", 1293.77], ["$733.11", "$733.11", 733.11], ["$83.52", "$83.52", 83.52], ["$0.00", "$0.00", 0],
    ["$1,293.77 19 recipients", "$1,293.77", 1293.77], ["19 recipients $1,293.77", "$1,293.77", 1293.77],
    ["$1,293.7719 recipients", "$1,293.77", 1293.77], ["$0.0019 recipients", "$0.00", 0], ["$12.0019 recipients", "$12.00", 12],
    ["€1,234.50", "€1,234.50", 1234.5], ["1.293,77 €", "1.293,77 €", 1293.77], ["£16,600", "£16,600", 16600], ["CA$2,000.10", "CA$2,000.10", 2000.1],
    ["USD 1,234.56", "USD 1,234.56", 1234.56], ["1,234.56 USD", "1,234.56 USD", 1234.56], ["1234.5", "1234.5", 1234.5],
  ])("%s → %s (%d)", (raw, display, amount) => expect(parseCampaignMoney(raw)).toEqual({ display, amount }));
  it.each(["—", "– 19 recipients", "", "n/a", "19 recipients", "4.2%"])("%s has no Placed Order value (null, never 0)", (raw) => expect(parseCampaignMoney(raw)).toBeNull());
  it("the copy inside the injected adapter is identical to the exported money parser", () => {
    const body = (source: string, start: number) => { let depth = 0; for (let index = source.indexOf("{", source.indexOf(")", start)); index < source.length; index += 1) { if (source[index] === "{") depth += 1; if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1); } return ""; };
    const adapter = prepareCampaignsCaptureDocument.toString();
    const injected = body(adapter, adapter.search(/function parseCampaignMoney\d*\(/));
    const canonical = (source: string) => source.replace(/parseCampaignMoney\d*/g, "parseCampaignMoney").replace(/\s+/g, "");
    expect(injected.length).toBeGreaterThan(200);
    expect(canonical(injected)).toBe(canonical(parseCampaignMoney.toString()));
  });
});

describe("Send day placement for year-less Klaviyo dates", () => {
  const week = { startDate: "2026-12-10", endDate: "2026-12-16" };
  it("places a year-less date only inside the report period", () => {
    expect(campaignSendDay("Dec 11, 9:00 AM", "America/New_York", week)).toBe("2026-12-11");
    expect(campaignSendDay("Sent Thu, Dec 11 at 9:00 AM", "America/New_York", week)).toBeNull();
    expect(campaignSendDay("Sent Dec 11 at 9:00 AM", "America/New_York", week)).toBe("2026-12-11");
    expect(campaignSendDay("Nov 2, 9:00 AM", "America/New_York", week)).toBeNull();
    expect(campaignSendDay("Dec 11, 9:00 AM", "America/New_York")).toBeNull();
    expect(campaignSendDay("Dec 11 9:00 AM EST", "America/New_York", week)).toBe("2026-12-11");
  });
  it("places a year-less date across a December/January period by the period's own years", () => {
    const span = { startDate: "2026-12-28", endDate: "2027-01-03" };
    expect(campaignSendDay("Jan 2, 9:00 AM", "UTC", span)).toBe("2027-01-02");
    expect(campaignSendDay("Dec 29, 9:00 AM", "UTC", span)).toBe("2026-12-29");
  });
  it("dates with a year are unchanged", () => expect(campaignSendDay("Dec 11, 2026 9:00 AM", "America/New_York", week)).toBe("2026-12-11"));
});

describe("Strict report-period placement of year-less send dates (owner-approved 2026-12-18)", () => {
  const week = { startDate: "2026-12-10", endDate: "2026-12-16" };
  const crossYear = { startDate: "2026-12-28", endDate: "2027-01-03" };
  it("1–2. the one candidate year from the period that puts the date inside it", () => {
    expect(placeYearlessSendDay("Dec 11, 9:00 AM", week)).toEqual({ outcome: "placed", day: "2026-12-11" });
    expect(placeYearlessSendDay("Aug 14, 9:00 AM", { startDate: "2026-08-01", endDate: "2026-08-31" })).toEqual({ outcome: "placed", day: "2026-08-14" });
  });
  it('3 + 7. no candidate fits → outside-period ("Nov 2" for Dec 10–16, "Dec 17" one day after)', () => {
    expect(placeYearlessSendDay("Nov 2, 9:00 AM", week)).toEqual({ outcome: "outside-period" });
    expect(placeYearlessSendDay("Dec 17, 12:01 AM", week)).toEqual({ outcome: "outside-period" });
    expect(placeYearlessSendDay("Feb 29, 9:00 AM", { startDate: "2027-02-01", endDate: "2027-02-28" })).toEqual({ outcome: "outside-period" });
  });
  it("4. more than one candidate fits → ambiguous", () => expect(placeYearlessSendDay("Mar 3, 9:00 AM", { startDate: "2026-01-01", endDate: "2027-12-31" })).toEqual({ outcome: "ambiguous" }));
  it("5. never the browser/current year: the result is the same whatever today is", () => {
    vi.useFakeTimers();
    try {
      for (const now of ["2031-06-01T00:00:00Z", "2019-01-01T00:00:00Z"]) {
        vi.setSystemTime(new Date(now));
        expect(placeYearlessSendDay("Dec 11, 9:00 AM", week)).toEqual({ outcome: "placed", day: "2026-12-11" });
        expect(campaignSendDay("Dec 11, 9:00 AM", "America/New_York")).toBeNull();
      }
    } finally { vi.useRealTimers(); }
  });
  it("6. cross-year week: Dec 30 → 2026, Jan 2 → 2027", () => {
    expect(placeYearlessSendDay("Dec 30", crossYear)).toEqual({ outcome: "placed", day: "2026-12-30" });
    expect(placeYearlessSendDay("Jan 2, 9:00 AM", crossYear)).toEqual({ outcome: "placed", day: "2027-01-02" });
    expect(placeYearlessSendDay("Jan 5, 9:00 AM", crossYear)).toEqual({ outcome: "outside-period" });
  });
  it("dates that carry a year are not year-less", () => expect(placeYearlessSendDay("Dec 11, 2026 9:00 AM", week)).toEqual({ outcome: "not-yearless" }));
  it("the copy inside the injected adapter is identical to the exported helper", () => {
    const body = (source: string, start: number) => { let depth = 0; for (let index = source.indexOf("{", source.indexOf(")", start)); index < source.length; index += 1) { if (source[index] === "{") depth += 1; if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1); } return ""; };
    const adapter = prepareCampaignsCaptureDocument.toString();
    const injected = body(adapter, adapter.search(/function placeYearlessSendDay\d*\(/));
    const canonical = (source: string) => source.replace(/placeYearlessSendDay\d*/g, "placeYearlessSendDay").replace(/\s+/g, "");
    expect(injected.length).toBeGreaterThan(200);
    expect(canonical(injected)).toBe(canonical(placeYearlessSendDay.toString()));
  });
});
