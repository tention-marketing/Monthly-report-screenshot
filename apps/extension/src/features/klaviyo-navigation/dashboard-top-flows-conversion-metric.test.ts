import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_TARGETS, dashboardTargetFor, prepareDashboardCaptureDocument, type DashboardAdapterResult } from "./dashboard-capture.js";

/**
 * Live failure (Adept Engraving LLC, weekly Dec 11–17, 2026): Klaviyo Home showed Top performing flows with valid flow
 * rows, yet automatic capture failed 5/5 with TOP_FLOW_ROWS_NOT_FOUND, selection.decision "no_header". The account's
 * conversion metric is "Checkout Success", so its conversion column is headed "Checkout Success"; the adapter required
 * a header holding the literal "Placed Order". The conversion column is now matched against the client's verified
 * conversion metric, carried on the target descriptor, and every other column is mapped by its semantic header.
 */
const weekly = { startDate: "2026-12-11", endDate: "2026-12-17", previousStartDate: "2026-12-04", previousEndDate: "2026-12-10" };
const monthly = { startDate: "2026-11-01", endDate: "2026-11-30", previousStartDate: "2026-10-01", previousEndDate: "2026-10-31" };
const RANGE: Record<string, string> = { [weekly.startDate]: "Dec 11, 2026 - Dec 17, 2026", [monthly.startDate]: "Nov 1, 2026 - Nov 30, 2026" };
// Chrome serializes the adapter: run it exactly as injected, with no module scope.
const injected = new Function("target", "expected", `return (${prepareDashboardCaptureDocument.toString()})(target, expected);`) as typeof prepareDashboardCaptureDocument;

type Row = { name: string; status: "Live" | "Manual" | "Draft"; type: string; deliveries: string; value: string; change: string };
// The recorded Adept Engraving Top performing flows rows (Dec 11–17, 2026), in Klaviyo's own order.
const ADEPT_ROWS: Row[] = [
  { name: "Browse Abandonment", status: "Live", type: "Email", deliveries: "743", value: "$339.90", change: "+0.76%" },
  { name: "Abandonment Checkout", status: "Live", type: "Email", deliveries: "341", value: "$287.06", change: "-18.86%" },
  { name: "Abandoned Cart", status: "Live", type: "Email", deliveries: "194", value: "$162.61", change: "-55.49%" },
  { name: "Site Abandonment", status: "Live", type: "Email", deliveries: "504", value: "$125.32", change: "-11.71%" },
  { name: "Welcome Series", status: "Live", type: "Email", deliveries: "212", value: "$98.40", change: "+4.10%" },
  { name: "Post Purchase", status: "Live", type: "Email", deliveries: "88", value: "$41.00", change: "+1.02%" },
  { name: "Winback", status: "Manual", type: "Email", deliveries: "61", value: "$12.50", change: "-3.30%" },
];
const ADEPT_HEADERS = ["Flow", "Status", "Type", "Deliveries", "Checkout Success", "Percent change"];
const PLACED_ORDER_HEADERS = ["Flow", "Status", "Type", "Deliveries", "Placed Order", "Percent change"];

interface Zoom { innerWidth: number; innerHeight: number; devicePixelRatio: number }
// macOS Retina, 1512 px window: 100% and 50% browser zoom (CSS viewport doubles, device pixel ratio halves).
const ZOOM_100: Zoom = { innerWidth: 1512, innerHeight: 900, devicePixelRatio: 2 };
const ZOOM_50: Zoom = { innerWidth: 3024, innerHeight: 1800, devicePixelRatio: 1 };

interface Fixture {
  period?: typeof weekly;
  /** Header cell HTML (plain text is wrapped in one span, as Klaviyo renders it). */
  headers?: string[];
  rows?: Row[];
  /** Appended after the flow rows: a structural row that is not a flow (no status). */
  extraRowHtml?: string;
  zoom?: Zoom;
}

let rowCount = 0; let scrollTop = 0; let zoom: Zoom = ZOOM_100;
const CARD = { left: 120, top: 160, width: 1200 };
const HEADER_H = 40; const ROW_H = 56;
function box(left: number, top: number, width: number, height: number): DOMRect {
  return { x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}
const tableTop = () => CARD.top - scrollTop + 90;
const rowBox = (index: number) => box(CARD.left + 24, tableTop() + HEADER_H + index * ROW_H, CARD.width - 48, ROW_H);

function cellsOf(row: Row): string {
  return `<td role="cell"><div><a><span>${row.name}</span></a></div></td><td role="cell"><div role="status"><span>${row.status}</span></div></td><td role="cell"><span>${row.type}</span></td><td role="cell"><span>${row.deliveries}</span></td><td role="cell"><span>${row.value}</span></td><td role="cell"><span>${row.change}</span></td>`;
}

function install(fixture: Fixture = {}): void {
  const period = fixture.period ?? weekly; const range = RANGE[period.startDate]!;
  const headers = fixture.headers ?? ADEPT_HEADERS; const rows = fixture.rows ?? ADEPT_ROWS;
  zoom = fixture.zoom ?? ZOOM_100; scrollTop = 0; rowCount = rows.length + (fixture.extraRowHtml ? 1 : 0);
  window.history.replaceState({}, "", "/dashboard");
  const head = headers.map((cell) => `<th>${cell.startsWith("<") ? cell : `<span>${cell}</span>`}</th>`).join("");
  const body = rows.map((row, index) => `<tr data-row="${index}">${cellsOf(row)}</tr>`).join("") + (fixture.extraRowHtml ? fixture.extraRowHtml.replace("<tr", `<tr data-row="${rows.length}"`) : "");
  document.body.innerHTML = `<div id="app-scroller" style="overflow-y: auto"><main>
    <header><span>Conversion metric</span><button aria-label="Time period">Time period</button><p>${range} compared to previous period</p></header>
    <div id="tf-card"><div><h3 id="tf-heading">Top performing flows</h3><span>${range}</span></div><div><button><span>View all flows</span></button></div>
      <table id="tf-table" role="table"><thead><tr id="tf-header" role="row">${head}</tr></thead><tbody>${body}</tbody></table>
    </div></main></div>`;
  const scroller = document.getElementById("app-scroller")!;
  vi.spyOn(window, "innerWidth", "get").mockImplementation(() => zoom.innerWidth);
  vi.spyOn(window, "innerHeight", "get").mockImplementation(() => zoom.innerHeight);
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: () => zoom.devicePixelRatio });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = Math.max(0, Math.min(value, 2_000)); } });
  Object.defineProperty(scroller, "offsetWidth", { configurable: true, get: () => zoom.innerWidth });
  Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => zoom.innerWidth });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => zoom.innerHeight });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 3_000 });
  if (!("scrollIntoView" in HTMLElement.prototype)) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.id === "app-scroller" || this.tagName === "MAIN") return box(0, 0, zoom.innerWidth, zoom.innerHeight);
    if (this.id === "tf-card") return box(CARD.left, CARD.top - scrollTop, CARD.width, 110 + HEADER_H + rowCount * ROW_H);
    if (this.id === "tf-heading") return box(CARD.left + 24, CARD.top - scrollTop + 20, 300, 30);
    if (this.id === "tf-table") return box(CARD.left + 24, tableTop(), CARD.width - 48, HEADER_H + rowCount * ROW_H);
    if (this.id === "tf-header" || this.tagName === "THEAD" || this.closest("thead")) return box(CARD.left + 24, tableTop(), CARD.width - 48, HEADER_H);
    const row = this.closest<HTMLElement>("[data-row]");
    if (row) return rowBox(Number(row.dataset.row));
    return box(0, 0, 0, 0);
  });
}

const target = (metric: string | null) => dashboardTargetFor("top_flows", { conversionMetric: metric });
type Selection = { decision?: string; includedRowCount?: number; availableRowCount?: number; candidates?: Array<{ rank: number; included: boolean; status: string }>; headerSemantics?: Record<string, unknown> };
const selectionOf = (result: DashboardAdapterResult): Selection => (result.ok
  ? (result.targetRect.layoutEvidence as { selection?: Selection } | undefined)?.selection
  : (result.diagnostics?.selection as Selection | undefined)) ?? {};
const outcome = (result: DashboardAdapterResult) => result.ok ? "ok" : `${result.code}: ${JSON.stringify(result.diagnostics?.selection ?? null).slice(0, 1_500)}`;
function expectCaptured(result: DashboardAdapterResult, included: number, available = included): void {
  expect(outcome(result)).toBe("ok");
  if (!result.ok) return;
  expect(result.targetRect).toMatchObject({ includedRowCount: included, availableRowCount: available });
  // Crop: card top through the last counted row only.
  expect(result.targetRect.y + result.targetRect.height).toBe(rowBox(included - 1).bottom);
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  document.body.innerHTML = ""; window.history.replaceState({}, "", "/");
});

describe("Top performing flows: the conversion column is the client's verified conversion metric, never a fixed name", () => {
  it("live fixture (Adept Engraving, weekly Dec 11–17): Checkout Success headers resolve semantically and the top 5 flows are captured", async () => {
    install();
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({
      expectedConversionMetric: "Checkout Success", headerMatched: true, rejectionReason: null,
      observedHeaders: ADEPT_HEADERS,
      normalizedHeaders: ["flow", "status", "type", "deliveries", "checkout success", "percent change"],
      resolvedColumns: { flow: 0, status: 1, type: 2, deliveries: 3, conversionMetric: 4, percentChange: 5 },
      cardTitle: "Top performing flows", period: { startDate: weekly.startDate, endDate: weekly.endDate },
    });
  }, 20_000);

  it("the previous adapter shape (target without a verified metric) fails closed with a named configuration code", async () => {
    install();
    const result = await injected(DASHBOARD_TARGETS.top_flows, weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_NOT_CONFIGURED" });
  });

  it("1. Placed Order client (regression)", async () => {
    install({ headers: PLACED_ORDER_HEADERS });
    expectCaptured(await injected(target("Placed Order"), weekly), 5, 7);
  }, 20_000);

  it("2. Checkout Success client", async () => {
    install({ headers: ADEPT_HEADERS });
    expectCaptured(await injected(target("Checkout Success"), weekly), 5, 7);
  }, 20_000);

  it("3. another arbitrary verified metric (Ordered Product)", async () => {
    install({ headers: ["Flow", "Status", "Type", "Deliveries", "Ordered Product", "Percent change"] });
    const result = await injected(target("Ordered Product"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ resolvedColumns: { conversionMetric: 4 } });
  }, 20_000);

  it("4. metric with extra, leading, trailing and non-breaking spaces", async () => {
    install({ headers: ["Flow", "Status", "Type", "Deliveries", "<span>\u00a0Checkout\u00a0 \n Success </span>", "Percent change"] });
    expectCaptured(await injected(target("  Checkout   Success "), weekly), 5, 7);
  }, 20_000);

  it("5. nested header text (metric split across elements, plus a nested sort indicator)", async () => {
    install({ headers: ["<span><span>Flow</span></span>", "<div><span>Status</span></div>", "Type", "<span><span>Deliveries</span></span>", "<div><span>Checkout</span> <span>Success</span><span aria-hidden=\"true\"></span></div>", "<span>Percent</span> <span>change</span>"] });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ resolvedColumns: { conversionMetric: 4 }, headerMatched: true });
  }, 20_000);

  it("6. uppercase / lowercase normalization", async () => {
    for (const [header, configured] of [["CHECKOUT SUCCESS", "Checkout Success"], ["checkout success", "CHECKOUT SUCCESS"], ["Checkout Success", "checkout success"]] as const) {
      install({ headers: ["FLOW", "status", "Type", "DELIVERIES", header, "Percent Change"] });
      expectCaptured(await injected(target(configured), weekly), 5, 7);
      vi.restoreAllMocks();
    }
  }, 60_000);

  it("7. structural columns reordered: every column is mapped by its header, never its position", async () => {
    const reordered: Row[] = ADEPT_ROWS.map((row) => ({ ...row }));
    install({ headers: ["Flow", "Checkout Success", "Deliveries", "Type", "Status", "Percent change"], rows: reordered });
    // Cells follow the reordered header: status is in column 4.
    document.querySelectorAll("tbody tr").forEach((tr, index) => {
      const row = reordered[index]!;
      tr.innerHTML = `<td role="cell"><a><span>${row.name}</span></a></td><td role="cell"><span>${row.value}</span></td><td role="cell"><span>${row.deliveries}</span></td><td role="cell"><span>${row.type}</span></td><td role="cell"><span>${row.status}</span></td><td role="cell"><span>${row.change}</span></td>`;
    });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ resolvedColumns: { flow: 0, conversionMetric: 1, deliveries: 2, type: 3, status: 4, percentChange: 5 } });
    // Status was read from the semantically resolved Status column (no role=status in these rows).
    expect(selectionOf(result).candidates?.slice(0, 5).every((candidate) => /^(?:Live|Manual)$/.test(candidate.status))).toBe(true);
  }, 20_000);

  it("8. wrong conversion metric is rejected: setup expects Checkout Success, the table shows Placed Order", async () => {
    install({ headers: PLACED_ORDER_HEADERS });
    const result = await injected(target("Checkout Success"), weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_MISMATCH" });
    if (result.ok) return;
    expect(result.diagnostics).toMatchObject({ expectedMetric: "Checkout Success", observedMetricHeaders: ["Placed Order"] });
    expect(selectionOf(result).headerSemantics).toMatchObject({ headerMatched: false, rejectionReason: "metric_mismatch", observedHeaders: PLACED_ORDER_HEADERS });
  }, 20_000);

  it("8b. the reverse mismatch is rejected too (setup Placed Order, table Checkout Success)", async () => {
    install({ headers: ADEPT_HEADERS });
    const result = await injected(target("Placed Order"), weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_MISMATCH", diagnostics: { expectedMetric: "Placed Order", observedMetricHeaders: ["Checkout Success"] } });
  }, 20_000);

  it("8c. a metric that is only part of the shown column name is not accepted (\"Order\" vs \"Placed Order\")", async () => {
    install({ headers: PLACED_ORDER_HEADERS });
    expect(await injected(target("Order"), weekly)).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_MISMATCH" });
  }, 20_000);

  it("9. missing conversion metric column is rejected and named", async () => {
    install({ headers: ["Flow", "Status", "Type", "Deliveries", "Percent change"], rows: ADEPT_ROWS });
    document.querySelectorAll("tbody tr").forEach((tr) => tr.lastElementChild?.previousElementSibling?.remove());
    const result = await injected(target("Checkout Success"), weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_MISMATCH", diagnostics: { expectedMetric: "Checkout Success", observedMetricHeaders: [] } });
    expect(selectionOf(result).headerSemantics).toMatchObject({ rejectionReason: "metric_missing" });
  }, 20_000);

  it("9b. a header missing a structural column (Type) is not the Top Flows header", async () => {
    // Status is kept so the card itself still resolves (its own gate); only the header proof is missing a column.
    install({ headers: ["Flow", "Status", "Channel", "Deliveries", "Checkout Success", "Percent change"] });
    const result = await injected(target("Checkout Success"), weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOW_ROWS_NOT_FOUND" });
    expect(selectionOf(result)).toMatchObject({ decision: "no_header", headerSemantics: { expectedConversionMetric: "Checkout Success", headerMatched: false, rejectionReason: "structural_columns_missing" } });
  }, 20_000);

  it.each([[1], [4], [5]])("10–12. %i flow row(s): captured as-is, never padded", async (count) => {
    install({ rows: ADEPT_ROWS.slice(0, count) });
    expectCaptured(await injected(target("Checkout Success"), weekly), count, count);
  }, 20_000);

  it("13. more than 5 flow rows: exactly the first 5", async () => {
    install({ rows: ADEPT_ROWS });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).candidates?.map((candidate) => candidate.included)).toEqual([true, true, true, true, true, false, false]);
  }, 20_000);

  it("14. a structural non-flow row (no flow status) is ignored", async () => {
    install({ rows: ADEPT_ROWS.slice(0, 3), extraRowHtml: `<tr><td role="cell"><span>Total</span></td><td role="cell"></td><td role="cell"></td><td role="cell"><span>1,278</span></td><td role="cell"><span>$789.57</span></td><td role="cell"></td></tr>` });
    expectCaptured(await injected(target("Checkout Success"), weekly), 3, 3);
  }, 20_000);

  it("15. exact weekly period is the period evidence", async () => {
    install({ period: weekly });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(result).toMatchObject({ observedPeriod: { startDate: "2026-12-11", endDate: "2026-12-17" } });
  }, 20_000);

  it("15b. a card showing another week is never captured", async () => {
    install({ period: monthly });
    const result = await injected(target("Checkout Success"), weekly);
    expect(result.ok).toBe(false);
  }, 30_000);

  it("16. monthly regression: the same shared parser with a calendar-month period (Placed Order and Checkout Success)", async () => {
    install({ period: monthly, headers: PLACED_ORDER_HEADERS });
    const placed = await injected(target("Placed Order"), monthly);
    expectCaptured(placed, 5, 7);
    expect(placed).toMatchObject({ observedPeriod: { startDate: "2026-11-01", endDate: "2026-11-30" } });
    vi.restoreAllMocks();
    install({ period: monthly, headers: ADEPT_HEADERS });
    expectCaptured(await injected(target("Checkout Success"), monthly), 5, 7);
  }, 40_000);

  it.each([["17. 50% zoom", ZOOM_50], ["18. 100% zoom", ZOOM_100]] as const)("%s: same header decision and the same top 5", async (_name, level) => {
    install({ zoom: level });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ headerMatched: true, resolvedColumns: { conversionMetric: 4 } });
  }, 20_000);

  it("19. Top Flows keeps Klaviyo's native order (DOM order), never re-ranked by value", async () => {
    // Values deliberately not descending: Klaviyo's order is the ranking.
    const rows = [ADEPT_ROWS[3]!, ADEPT_ROWS[0]!, ADEPT_ROWS[2]!, ADEPT_ROWS[1]!, ADEPT_ROWS[5]!, ADEPT_ROWS[4]!];
    install({ rows });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 6);
    expect(selectionOf(result).candidates?.map((candidate) => [candidate.rank, candidate.included])).toEqual([[1, true], [2, true], [3, true], [4, true], [5, true], [6, false]]);
    // The crop ends at the 5th DOM row, whatever its value.
    if (result.ok) expect(result.targetRect.y + result.targetRect.height).toBe(rowBox(4).bottom);
  }, 20_000);

  it("20. no client-specific or metric-specific logic in the shared adapter", () => {
    const adapter = prepareDashboardCaptureDocument.toString().toLowerCase();
    for (const forbidden of ["placed order", "checkout success", "ordered product", "adept", "club furniture", "steven dann"]) expect(adapter).not.toContain(forbidden);
    const source = readFileSync(resolve(process.cwd(), "src/features/klaviyo-navigation/dashboard-capture.ts"), "utf8").toLowerCase();
    for (const forbidden of ["placed order", "checkout success", "adept"]) expect(source).not.toContain(forbidden);
  });
});
