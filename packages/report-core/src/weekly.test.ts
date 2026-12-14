import { describe, expect, it } from "vitest";
import {
  addCalendarDays, calendarDaysInclusive, getMostRecentlyCompletedDay, getMostRecentlyCompletedWeekStart, getReportPeriod, getWeeklyReportPeriod, getWeeklyReportPeriodEnding, resolveWeekEnding,
  isCompletedPeriodAtInstant, resolveWeeklyReportPeriod, weeklyBucketMonth,
} from "./index.js";

describe("weekly report periods", () => {
  it.each([
    ["Monday start", "2026-12-07", "2026-12-13", "2026-11-30", "2026-12-06"],
    ["Tuesday start", "2026-12-08", "2026-12-14", "2026-12-01", "2026-12-07"],
    ["Sunday start", "2026-12-13", "2026-12-19", "2026-12-06", "2026-12-12"],
    ["year transition", "2026-12-28", "2027-01-03", "2026-12-21", "2026-12-27"],
    ["comparison crosses a year", "2027-01-03", "2027-01-09", "2026-12-27", "2027-01-02"],
    ["leap February", "2028-02-26", "2028-03-03", "2028-02-19", "2028-02-25"],
    ["normal February", "2027-02-26", "2027-03-04", "2027-02-19", "2027-02-25"],
  ])("%s: %s → %s, compared with %s → %s", (_label, start, end, previousStart, previousEnd) => {
    const period = getWeeklyReportPeriod(start);
    expect(period).toEqual({ startDate: start, endDate: end, previousStartDate: previousStart, previousEndDate: previousEnd });
    expect(calendarDaysInclusive(period.startDate, period.endDate)).toBe(7);
    expect(calendarDaysInclusive(period.previousStartDate, period.previousEndDate)).toBe(7);
    // The comparison ends the day before the week starts: no gap, no overlap.
    expect(addCalendarDays(period.previousEndDate, 1)).toBe(period.startDate);
  });

  it("is unaffected by daylight-saving transitions (dates are calendar dates, not instants)", () => {
    expect(getWeeklyReportPeriod("2026-03-05").endDate).toBe("2026-03-11");
    expect(getWeeklyReportPeriod("2026-10-29").endDate).toBe("2026-11-04");
  });

  it("derives the end date and rejects any range that is not exactly seven days", () => {
    expect(resolveWeeklyReportPeriod("2026-12-07")).toEqual({ ok: true, period: getWeeklyReportPeriod("2026-12-07") });
    expect(resolveWeeklyReportPeriod("2026-12-07", "2026-12-13").ok).toBe(true);
    expect(resolveWeeklyReportPeriod("2026-12-07", "2026-12-14")).toMatchObject({ ok: false, code: "NOT_SEVEN_DAYS" });
    expect(resolveWeeklyReportPeriod("2026-12-07", "2026-12-12")).toMatchObject({ ok: false, code: "NOT_SEVEN_DAYS" });
    expect(resolveWeeklyReportPeriod("2026-12-07", "2027-01-06")).toMatchObject({ ok: false, code: "NOT_SEVEN_DAYS" });
    expect(resolveWeeklyReportPeriod("2026-12-07", "2026-12-01")).toMatchObject({ ok: false, code: "END_BEFORE_START" });
    expect(resolveWeeklyReportPeriod("2026-02-30")).toMatchObject({ ok: false, code: "INVALID_START_DATE" });
    expect(resolveWeeklyReportPeriod("12/07/2026")).toMatchObject({ ok: false, code: "INVALID_START_DATE" });
    expect(resolveWeeklyReportPeriod("2026-12-07", "2026-13-01")).toMatchObject({ ok: false, code: "INVALID_END_DATE" });
  });

  it("counts a week complete only after its last day has ended in the client's timezone", () => {
    // 2026-12-14T03:00Z is still Dec 13 in New York but already Dec 14 in Kolkata.
    const instant = new Date("2026-12-14T03:00:00Z");
    expect(isCompletedPeriodAtInstant("2026-12-13", instant, "America/New_York")).toBe(false);
    expect(isCompletedPeriodAtInstant("2026-12-13", instant, "Asia/Kolkata")).toBe(true);
    expect(isCompletedPeriodAtInstant("2026-12-14", instant, "Asia/Kolkata")).toBe(false);
    expect(() => isCompletedPeriodAtInstant("2026-12-13", instant, "Not/AZone")).toThrow();
  });

  it("defaults to the seven days ending yesterday in the client's timezone", () => {
    expect(getMostRecentlyCompletedWeekStart(new Date("2026-12-14T12:00:00Z"), "America/New_York")).toBe("2026-12-07");
    expect(getMostRecentlyCompletedWeekStart(new Date("2026-12-14T03:00:00Z"), "America/New_York")).toBe("2026-12-06");
  });

  it("buckets a week by its start month only", () => {
    expect(weeklyBucketMonth("2026-12-28")).toEqual({ year: 2026, month: 12 });
    expect(weeklyBucketMonth("2026-11-30")).toEqual({ year: 2026, month: 11 });
  });

  it("leaves monthly period resolution unchanged", () => {
    expect(getReportPeriod({ year: 2026, month: 11 })).toEqual({ startDate: "2026-11-01", endDate: "2026-11-30", previousStartDate: "2026-10-01", previousEndDate: "2026-10-31" });
    expect(getReportPeriod({ year: 2026, month: 3 })).toEqual({ startDate: "2026-03-01", endDate: "2026-03-31", previousStartDate: "2026-02-01", previousEndDate: "2026-02-28" });
  });
});

describe("weekly reports by Week Ending (backward-looking)", () => {
  // 2026-12-14T15:00Z: Dec 14 afternoon in New York (and evening in India).
  const decFourteenNewYork = new Date("2026-12-14T15:00:00Z");
  // 2026-12-14T03:00Z: still Dec 13 (22:00) in New York, already Dec 14 (08:30) in India.
  const decThirteenNewYork = new Date("2026-12-14T03:00:00Z");

  it("1, 9. on client-local Dec 14 the latest Week Ending is Dec 13", () => {
    expect(getMostRecentlyCompletedDay(decFourteenNewYork, "America/New_York")).toBe("2026-12-13");
  });

  it("2, 3, 10, 11. Week Ending Dec 13 is Dec 7–13, compared with Nov 30–Dec 6, seven days each", () => {
    const period = getWeeklyReportPeriodEnding("2026-12-13");
    expect(period).toEqual({ startDate: "2026-12-07", endDate: "2026-12-13", previousStartDate: "2026-11-30", previousEndDate: "2026-12-06" });
    expect(calendarDaysInclusive(period.startDate, period.endDate)).toBe(7);
    expect(calendarDaysInclusive(period.previousStartDate, period.previousEndDate)).toBe(7);
    expect(addCalendarDays(period.previousEndDate, 1)).toBe(period.startDate);
  });

  it("4. older completed weeks stay available: Week Ending Dec 6 is Nov 30–Dec 6, compared with Nov 23–29", () => {
    expect(resolveWeekEnding("2026-12-06", decFourteenNewYork, "America/New_York")).toMatchObject({ ok: true, period: { startDate: "2026-11-30", endDate: "2026-12-06", previousStartDate: "2026-11-23", previousEndDate: "2026-11-29" } });
  });

  it("5, 6. refuses the client's in-progress day and any future date", () => {
    expect(resolveWeekEnding("2026-12-14", decFourteenNewYork, "America/New_York")).toMatchObject({ ok: false, code: "WEEK_ENDING_NOT_COMPLETED", latestWeekEnding: "2026-12-13" });
    expect(resolveWeekEnding("2026-12-20", decFourteenNewYork, "America/New_York")).toMatchObject({ ok: false, code: "WEEK_ENDING_NOT_COMPLETED" });
    expect(resolveWeekEnding("2026-12-13", decFourteenNewYork, "America/New_York").ok).toBe(true);
  });

  it("7, 8. the client's timezone decides, not India's (or the browser's/server's) date", () => {
    // Already Dec 14 in India, still Dec 13 in New York: the latest Week Ending for a New York client is Dec 12.
    expect(getMostRecentlyCompletedDay(decThirteenNewYork, "America/New_York")).toBe("2026-12-12");
    expect(getMostRecentlyCompletedDay(decThirteenNewYork, "Asia/Kolkata")).toBe("2026-12-13");
    expect(resolveWeekEnding("2026-12-13", decThirteenNewYork, "America/New_York")).toMatchObject({ ok: false, code: "WEEK_ENDING_NOT_COMPLETED", latestWeekEnding: "2026-12-12" });
    expect(resolveWeekEnding("2026-12-12", decThirteenNewYork, "America/New_York").ok).toBe(true);
  });

  it("refuses an impossible date and an invalid timezone", () => {
    expect(resolveWeekEnding("2026-02-30", decFourteenNewYork, "America/New_York")).toMatchObject({ ok: false, code: "INVALID_WEEK_ENDING" });
    expect(resolveWeekEnding("2026-12-06", decFourteenNewYork, "Not/AZone")).toMatchObject({ ok: false, code: "INVALID_WEEK_ENDING" });
  });

  it("is the same week the start-date resolver stores, so weekly reports created before keep reopening", () => {
    expect(getWeeklyReportPeriodEnding("2026-12-13")).toEqual(getWeeklyReportPeriod("2026-12-07"));
    expect(getWeeklyReportPeriodEnding("2027-01-03")).toEqual(getWeeklyReportPeriod("2026-12-28"));
  });
});
