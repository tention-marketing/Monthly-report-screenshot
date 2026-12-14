import { describe, expect, it } from "vitest";
import { getWeekEndingBounds, previewWeekEnding } from "./month-options.js";

/** The Week Ending picker's limits come from the client's timezone only (run this file under any TZ: same result). */
describe("Week Ending bounds use the client's timezone, never the browser's", () => {
  it("on client-local Dec 14 (New York) the latest and default Week Ending is Dec 13", () => {
    expect(getWeekEndingBounds(new Date("2026-12-14T15:00:00Z"), "America/New_York")).toEqual({ latestWeekEnding: "2026-12-13", defaultWeekEnding: "2026-12-13" });
  });
  it("while it is already Dec 14 in India but still Dec 13 in New York, a New York client's latest Week Ending is Dec 12", () => {
    const now = new Date("2026-12-14T03:00:00Z");
    expect(getWeekEndingBounds(now, "America/New_York").latestWeekEnding).toBe("2026-12-12");
    expect(getWeekEndingBounds(now, "Asia/Kolkata").latestWeekEnding).toBe("2026-12-13");
    expect(previewWeekEnding("2026-12-13", now, "America/New_York")).toMatchObject({ ok: false });
    expect(previewWeekEnding("2026-12-12", now, "America/New_York")).toMatchObject({ ok: true, period: { startDate: "2026-12-06", endDate: "2026-12-12", previousStartDate: "2026-11-29", previousEndDate: "2026-12-05" } });
  });
  it("Week Ending Dec 13 previews Dec 7–13 against Nov 30–Dec 6; Dec 14 and later are refused that day", () => {
    const now = new Date("2026-12-14T15:00:00Z");
    expect(previewWeekEnding("2026-12-13", now, "America/New_York")).toEqual({ ok: true, period: { startDate: "2026-12-07", endDate: "2026-12-13", previousStartDate: "2026-11-30", previousEndDate: "2026-12-06" } });
    expect(previewWeekEnding("2026-12-14", now, "America/New_York")).toMatchObject({ ok: false, message: expect.stringContaining("The latest you can choose is Dec 13, 2026") });
    expect(previewWeekEnding("2027-01-01", now, "America/New_York").ok).toBe(false);
  });
});
