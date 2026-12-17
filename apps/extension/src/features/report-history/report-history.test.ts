import { describe, expect, it } from "vitest";
import type { ReportDraft } from "@tention/report-schema";
import { deletedNotice, deleteFailureMessage, deleteQuestion, groupClientReports, reportRowTitle } from "./report-history.js";

const monthly = (id: string, clientId: string, year: number, month: number): ReportDraft => ({
  id, client: { id: clientId, name: "Same Name", timezone: "America/New_York", currency: "USD" }, reportMonth: { year, month },
  period: { startDate: `${year}-${String(month).padStart(2, "0")}-01`, endDate: `${year}-${String(month).padStart(2, "0")}-28`, previousStartDate: "x", previousEndDate: "x" },
  status: "generated", updatedAt: "2026-12-01T00:00:00Z",
}) as unknown as ReportDraft;
const weekly = (id: string, clientId: string, startDate: string, endDate: string): ReportDraft => ({
  ...monthly(id, clientId, Number(startDate.slice(0, 4)), Number(startDate.slice(5, 7))), reportType: "weekly",
  period: { startDate, endDate, previousStartDate: "x", previousEndDate: "x" },
}) as ReportDraft;

describe("client report history grouping", () => {
  const reports = [
    monthly("m1", "luv", 2026, 8), weekly("w1", "luv", "2026-11-20", "2026-11-26"), monthly("m2", "luv", 2026, 11),
    monthly("m3", "luv", 2025, 12), weekly("w2", "luv", "2026-12-10", "2026-12-16"), weekly("w3", "luv", "2026-11-27", "2026-12-03"),
    monthly("x1", "other", 2026, 11), weekly("x2", "other", "2026-12-10", "2026-12-16"),
  ];

  it("keeps only this client's reports (by id, even with the same name), Monthly and Weekly apart, newest first", () => {
    const { monthly: m, weekly: w } = groupClientReports(reports, "luv");
    expect(m.map(({ id }) => id)).toEqual(["m2", "m1", "m3"]); // Nov 2026, Aug 2026, Dec 2025 (year boundary)
    expect(w.map(({ id }) => id)).toEqual(["w2", "w3", "w1"]);
    expect([...m, ...w].every((report) => report.client.id === "luv")).toBe(true);
  });

  it("never drops a report: every one of a long history is kept", () => {
    const many = Array.from({ length: 60 }, (_, index) => weekly(`w${index}`, "luv", new Date(Date.UTC(2026, 0, 1) + index * 7 * 86_400_000).toISOString().slice(0, 10), "2026-12-31"));
    expect(groupClientReports(many, "luv").weekly).toHaveLength(60);
  });

  it("labels: Monthly by month, Weekly by exact range (never the month bucket), with identity in the confirmation", () => {
    expect(reportRowTitle(monthly("m", "luv", 2026, 11))).toBe("November 2026");
    expect(reportRowTitle(weekly("w", "luv", "2026-12-10", "2026-12-16"))).toBe("Dec 10–16, 2026");
    expect(reportRowTitle(weekly("w", "luv", "2026-11-27", "2026-12-03"))).toBe("Nov 27 – Dec 3, 2026");
    expect(deleteQuestion(weekly("w", "luv", "2026-12-10", "2026-12-16"))).toBe("Delete Weekly Dec 10–16, 2026?");
    expect(deleteQuestion(monthly("m", "luv", 2026, 11))).toBe("Delete November 2026 Monthly report?");
    expect(deletedNotice(weekly("w", "luv", "2026-12-10", "2026-12-16"))).toBe("Weekly Dec 10–16, 2026 report deleted.");
  });

  it("explains a refused delete without claiming anything was deleted", () => {
    const report = monthly("m", "luv", 2026, 11);
    expect(deleteFailureMessage(report, "REPORT_DELETE_BLOCKED_GENERATING")).toMatch(/currently generating.*Nothing was deleted/);
    expect(deleteFailureMessage(report, "REPORT_BUSY")).toMatch(/currently generating/);
    expect(deleteFailureMessage(report, "REPORT_VERSION_CONFLICT")).toMatch(/Nothing was deleted/);
  });
});
