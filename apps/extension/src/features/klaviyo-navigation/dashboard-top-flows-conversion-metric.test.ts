import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_TARGETS, dashboardTargetFor, prepareDashboardCaptureDocument, type DashboardAdapterResult } from "./dashboard-capture.js";

/**
 * Live failures, Adept Engraving LLC, weekly Dec 11–17, 2026 (Client Setup: Placed Order / Xiv7fE, verified):
 *  1. Top Flows failed 5/5 with TOP_FLOW_ROWS_NOT_FOUND / no_header: the adapter required the literal header
 *     "Placed Order", and Klaviyo Home's Conversion metric was on "Checkout Success".
 *  2. With semantic headers, the adapter detected TOP_FLOWS_CONVERSION_METRIC_MISMATCH and stopped: Home's Conversion
 *     metric selector was never set to the client's metric.
 * Client Setup is authoritative: Home's selector is normalized to it (exact option), then BOTH the selector and the
 * Top performing flows conversion column must show it before anything is captured.
 */
const weekly = { startDate: "2026-12-11", endDate: "2026-12-17", previousStartDate: "2026-12-04", previousEndDate: "2026-12-10" };
const monthly = { startDate: "2026-11-01", endDate: "2026-11-30", previousStartDate: "2026-10-01", previousEndDate: "2026-10-31" };
const RANGE: Record<string, string> = { [weekly.startDate]: "Dec 11, 2026 - Dec 17, 2026", [monthly.startDate]: "Nov 1, 2026 - Nov 30, 2026" };
// Chrome serializes the adapter: run it exactly as injected, with no module scope.
const injected = new Function("target", "expected", "dialogTimeoutMs", "periodConfirmTimeoutMs",
  `return (${prepareDashboardCaptureDocument.toString()})(target, expected, dialogTimeoutMs, periodConfirmTimeoutMs);`) as typeof prepareDashboardCaptureDocument;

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
const headersFor = (metric: string) => ["Flow", "Status", "Type", "Deliveries", metric, "Percent change"];
// Klaviyo lists every account metric; near-misses come first so only an exact match can pick the right one.
const METRICS = ["Active on Site", "Placed Order Value", "Ordered Product", "Checkout Success", "Placed Order", "Started Checkout", "Viewed Product"];

interface Zoom { innerWidth: number; innerHeight: number; devicePixelRatio: number }
// macOS Retina 1512 px window at 100% and 50% zoom (CSS viewport doubles, DPR halves); Windows 1407 px at 125% scaling.
const ZOOM_100: Zoom = { innerWidth: 1512, innerHeight: 900, devicePixelRatio: 2 };
const ZOOM_50: Zoom = { innerWidth: 3024, innerHeight: 1800, devicePixelRatio: 1 };
const WINDOWS_125: Zoom = { innerWidth: 1407, innerHeight: 860, devicePixelRatio: 1.25 };

/** A Klaviyo-like Conversion metric selector: re-rendered nodes, a portal listbox, optional search and late tables. */
interface Selector {
  /** The metric Home shows; null renders the "Conversion metric" label with no control. */
  home: string | null;
  options?: string[];
  opensOn?: "click" | "pointerdown";
  /** The open listbox is replaced by a fresh one shortly after opening. */
  rerenderWhileOpen?: boolean;
  /** Only the first three metrics are listed until the search box is used. */
  searchable?: boolean;
  /** false: choosing an option leaves the control unchanged. */
  controlFollows?: boolean;
  /** When the flow table re-renders to the chosen metric; null = never. */
  tableDelayMs?: number | null;
}
interface Fixture { period?: typeof weekly; headers?: string[]; rows?: Row[]; extraRowHtml?: string; zoom?: Zoom; selector?: Selector }

let rowCount = 0; let scrollTop = 0; let zoom: Zoom = ZOOM_100;
let sim = { home: null as string | null, open: false, opens: 0, selections: [] as string[], controlNodes: [] as Element[], listboxNodes: [] as Element[], tableMetric: null as string | null };
const removers: Array<() => void> = []; const timers: number[] = [];
const CARD = { left: 120, top: 160, width: 1200 };
const HEADER_H = 40; const ROW_H = 56;
function box(left: number, top: number, width: number, height: number): DOMRect {
  return { x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}
const tableTop = () => CARD.top - scrollTop + 90;
const rowBox = (index: number) => box(CARD.left + 24, tableTop() + HEADER_H + index * ROW_H, CARD.width - 48, ROW_H);
const cellsOf = (row: Row) => `<td role="cell"><div><a><span>${row.name}</span></a></div></td><td role="cell"><div role="status"><span>${row.status}</span></div></td><td role="cell"><span>${row.type}</span></td><td role="cell"><span>${row.deliveries}</span></td><td role="cell"><span>${row.value}</span></td><td role="cell"><span>${row.change}</span></td>`;
const on = (type: string, listener: (event: Event) => void) => { document.addEventListener(type, listener, true); removers.push(() => document.removeEventListener(type, listener, true)); };

function install(fixture: Fixture = {}): void {
  const period = fixture.period ?? weekly; const range = RANGE[period.startDate]!;
  const rows = fixture.rows ?? ADEPT_ROWS; const selector: Selector = fixture.selector ?? { home: "Placed Order" };
  const options = selector.options ?? METRICS;
  zoom = fixture.zoom ?? ZOOM_100; scrollTop = 0; rowCount = rows.length + (fixture.extraRowHtml ? 1 : 0);
  sim = { home: selector.home, open: false, opens: 0, selections: [], controlNodes: [], listboxNodes: [], tableMetric: selector.home };
  window.history.replaceState({}, "", "/dashboard");
  const headHtml = (headers: string[]) => headers.map((cell) => `<th>${cell.startsWith("<") ? cell : `<span>${cell}</span>`}</th>`).join("");
  const bodyHtml = () => rows.map((row, index) => `<tr data-row="${index}">${cellsOf(row)}</tr>`).join("") + (fixture.extraRowHtml ? fixture.extraRowHtml.replace("<tr", `<tr data-row="${rows.length}"`) : "");
  document.body.innerHTML = `<div id="app-scroller" style="overflow-y: auto"><main>
    <header><span>Conversion metric</span><span id="metric-slot"></span><button aria-label="Time period">Time period</button><p>${range} compared to previous period</p></header>
    <div id="tf-card"><div><h3 id="tf-heading">Top performing flows</h3><span>${range}</span></div><div><button><span>View all flows</span></button></div>
      <table id="tf-table" role="table"><thead><tr id="tf-header" role="row">${headHtml(fixture.headers ?? headersFor(selector.home ?? "Placed Order"))}</tr></thead><tbody>${bodyHtml()}</tbody></table>
    </div></main></div>`;
  // Klaviyo re-renders the control, the table header and its rows with new nodes.
  const renderControl = () => {
    const slot = document.getElementById("metric-slot")!;
    slot.innerHTML = sim.home === null ? "" : `<button class="metric-control" aria-haspopup="listbox" aria-expanded="${sim.open}"><span>${sim.home}</span><span aria-hidden="true">▾</span></button>`;
    if (slot.firstElementChild) sim.controlNodes.push(slot.firstElementChild);
  };
  const renderTable = (metric: string) => {
    sim.tableMetric = metric;
    document.getElementById("tf-header")!.outerHTML = `<tr id="tf-header" role="row">${headHtml(headersFor(metric))}</tr>`;
    document.querySelector("#tf-table tbody")!.innerHTML = bodyHtml();
  };
  const listed = (query: string) => (selector.searchable && !query ? options.slice(0, 3) : options.filter((option) => option.toLowerCase().includes(query.toLowerCase())));
  const optionsHtml = (query: string) => listed(query).map((option) => `<div role="option"><span>${option}</span></div>`).join("");
  const close = () => { document.getElementById("metric-listbox")?.remove(); sim.open = false; renderControl(); };
  const open = () => {
    sim.open = true; sim.opens += 1; renderControl();
    document.body.insertAdjacentHTML("beforeend", `<div id="metric-listbox" role="listbox">${selector.searchable ? `<input type="text" aria-label="Search metrics" />` : ""}<div id="metric-options">${optionsHtml("")}</div></div>`);
    sim.listboxNodes.push(document.getElementById("metric-listbox")!);
    if (selector.rerenderWhileOpen) timers.push(window.setTimeout(() => {
      const current = document.getElementById("metric-listbox"); if (!current) return;
      const fresh = current.cloneNode(true) as Element; current.replaceWith(fresh); sim.listboxNodes.push(fresh);
    }, 60));
  };
  const toggle = (event: Event) => { if ((event.target as Element).closest?.(".metric-control")) { if (sim.open) close(); else open(); } };
  on(selector.opensOn ?? "click", toggle);
  on("click", (event) => {
    const option = (event.target as Element).closest?.("#metric-listbox [role=option]"); if (!option) return;
    const chosen = option.textContent!.trim(); sim.selections.push(chosen);
    document.getElementById("metric-listbox")?.remove(); sim.open = false;
    if (selector.controlFollows !== false) sim.home = chosen;
    renderControl();
    const delay = selector.tableDelayMs === undefined ? 0 : selector.tableDelayMs;
    if (delay === 0) renderTable(chosen); else if (delay !== null) timers.push(window.setTimeout(() => renderTable(chosen), delay));
  });
  on("input", (event) => { const input = event.target as HTMLInputElement; if (input.closest("#metric-listbox")) document.getElementById("metric-options")!.innerHTML = optionsHtml(input.value); });
  on("keydown", (event) => { if ((event as KeyboardEvent).key === "Escape" && sim.open) close(); });
  renderControl();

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
    if (this.closest("header") || this.closest("#metric-listbox")) return box(16, 16, 200, 32);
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
type Selection = { decision?: string; candidates?: Array<{ rank: number; included: boolean; status: string }>; headerSemantics?: Record<string, unknown> };
const selectionOf = (result: DashboardAdapterResult): Selection => (result.ok
  ? (result.targetRect.layoutEvidence as { selection?: Selection } | undefined)?.selection
  : (result.diagnostics?.selection as Selection | undefined)) ?? {};
const metricStep = (result: DashboardAdapterResult) => (result.ok ? result.targetRect.layoutEvidence?.conversionMetricControl : result.diagnostics?.conversionMetricControl) as Record<string, unknown> | undefined;
const outcome = (result: DashboardAdapterResult) => result.ok ? "ok" : `${result.code}: ${JSON.stringify({ metric: result.diagnostics?.conversionMetricControl, selection: result.diagnostics?.selection ?? null }).slice(0, 2_000)}`;
function expectCaptured(result: DashboardAdapterResult, included: number, available = included): void {
  expect(outcome(result)).toBe("ok");
  if (!result.ok) return;
  expect(result.targetRect).toMatchObject({ includedRowCount: included, availableRowCount: available });
  expect(result.targetRect.y + result.targetRect.height).toBe(rowBox(included - 1).bottom);
}
/** What was on the page when the capture was taken: the control and the table must both show `metric`. */
function expectCapturedUnder(result: DashboardAdapterResult, metric: string): void {
  expect(outcome(result)).toBe("ok");
  expect(sim.home).toBe(metric); expect(sim.tableMetric).toBe(metric);
  expect(selectionOf(result).headerSemantics).toMatchObject({ headerMatched: true, observedMetricHeaders: [metric] });
  expect(metricStep(result)).toMatchObject({ controlFound: true, tableHeaderVerified: true });
}

afterEach(() => {
  removers.splice(0).forEach((remove) => remove()); timers.splice(0).forEach((id) => window.clearTimeout(id));
  vi.restoreAllMocks();
  delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  document.body.innerHTML = ""; window.history.replaceState({}, "", "/");
});

describe("Klaviyo Home's Conversion metric is normalized to Client Setup before Top Flows is captured", () => {
  it("Home = Checkout Success: the configured Placed Order is selected automatically, verified on the control and the table, then captured", async () => {
    install({ selector: { home: "Checkout Success" } });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.selections).toEqual(["Placed Order"]);
    expect(metricStep(result)).toMatchObject({ expectedMetric: "Placed Order", matchedBefore: false, switched: true, optionChosen: "Placed Order", valueVerified: expect.stringContaining("placed order") });
  }, 20_000);

  it("1. Home already shows Placed Order: no click, captured as-is", async () => {
    install({ selector: { home: "Placed Order" } });
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.opens).toBe(0); expect(sim.selections).toEqual([]);
    expect(metricStep(result)).toMatchObject({ matchedBefore: true });
    expect(metricStep(result)).not.toHaveProperty("switched");
  }, 20_000);

  it("2. Home = Checkout Success → Placed Order is selected (one open, one selection)", async () => {
    install({ selector: { home: "Checkout Success" } });
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.opens).toBe(1); expect(sim.selections).toEqual(["Placed Order"]);
  }, 20_000);

  it("3. another metric → the configured metric (Active on Site → Ordered Product)", async () => {
    install({ selector: { home: "Active on Site" } });
    const result = await injected(target("Ordered Product"), weekly);
    expectCapturedUnder(result, "Ordered Product");
    expect(sim.selections).toEqual(["Ordered Product"]);
  }, 20_000);

  it("4. the selector opens normally, whether Klaviyo opens it on click or on pointer down", async () => {
    for (const opensOn of ["click", "pointerdown"] as const) {
      install({ selector: { home: "Checkout Success", opensOn } });
      const result = await injected(target("Placed Order"), weekly);
      expectCapturedUnder(result, "Placed Order");
      expect(sim.opens).toBe(1);
      removers.splice(0).forEach((remove) => remove()); vi.restoreAllMocks();
    }
  }, 40_000);

  it("5. the listbox is re-rendered while open: the option is found in the fresh listbox", async () => {
    install({ selector: { home: "Checkout Success", rerenderWhileOpen: true } });
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.listboxNodes.length).toBeGreaterThanOrEqual(2);
  }, 20_000);

  it("6. exact option matching: never Placed Order Value, Ordered Product or Checkout Success", async () => {
    install({ selector: { home: "Checkout Success", options: ["Placed Order Value", "Ordered Product", "Checkout Success", "Placed Order Subscription", "Placed Order"] } });
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.selections).toEqual(["Placed Order"]);
  }, 20_000);

  it("6b. two options with exactly the configured name cannot be told apart: fails closed, nothing selected", async () => {
    install({ selector: { home: "Checkout Success", options: ["Checkout Success", "Placed Order", "Placed Order"] } });
    const result = await injected(target("Placed Order"), weekly);
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_AMBIGUOUS" });
    expect(sim.selections).toEqual([]); expect(sim.open).toBe(false);
  }, 20_000);

  it("7. the configured metric is not listed: HOME_CONVERSION_METRIC_NOT_AVAILABLE, popup closed, nothing captured", async () => {
    install({ selector: { home: "Checkout Success", options: ["Active on Site", "Checkout Success", "Placed Order Value"] } });
    const result = await injected(target("Placed Order"), weekly);
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_AVAILABLE", diagnostics: { conversionMetricControl: { expectedMetric: "Placed Order", controlFound: true } } });
    expect(sim.selections).toEqual([]); expect(sim.open).toBe(false);
    const attempts = (metricStep(result)!.openAttempts as Array<{ options: string[] }>);
    expect(attempts.at(-1)!.options).toEqual(["Active on Site", "Checkout Success", "Placed Order Value"]);
  }, 20_000);

  it("7b. a searchable selector listing only some metrics: the exact metric is searched for, then selected", async () => {
    install({ selector: { home: "Checkout Success", searchable: true } });
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(sim.selections).toEqual(["Placed Order"]);
  }, 20_000);

  it("8. no Conversion metric control on the page: HOME_CONVERSION_METRIC_CONTROL_NOT_FOUND", async () => {
    install({ selector: { home: null }, headers: headersFor("Placed Order") });
    const result = await injected(target("Placed Order"), weekly);
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_CONTROL_NOT_FOUND", diagnostics: { conversionMetricControl: { controlFound: false } } });
  }, 20_000);

  it("9 + 10. the control switches at once but the table is still the old metric for a while: waits, then captures the re-rendered table", async () => {
    install({ selector: { home: "Checkout Success", tableDelayMs: 1_500 } });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7);
    expectCapturedUnder(result, "Placed Order");
  }, 20_000);

  it("11. the table never re-renders: HOME_CONVERSION_METRIC_NOT_APPLIED (retryable) after a bounded wait, the old metric is never captured", async () => {
    install({ selector: { home: "Checkout Success", tableDelayMs: null } });
    const started = Date.now();
    const result = await injected(target("Placed Order"), weekly, undefined, 2_000);
    // The shared Home gate: the control changed, but the card's content never re-rendered under the new metric.
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_APPLIED" });
    expect(result).not.toHaveProperty("targetRect");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(sim.home).toBe("Placed Order"); expect(sim.tableMetric).toBe("Checkout Success");
  }, 20_000);

  it("11b. the option is clicked but the control does not change: HOME_CONVERSION_METRIC_NOT_APPLIED", async () => {
    install({ selector: { home: "Checkout Success", controlFollows: false, tableDelayMs: null } });
    const result = await injected(target("Placed Order"), weekly, undefined, 2_000);
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_APPLIED" });
    // The exact option is re-selected a bounded number of times (a click may land on a replaced node), never another one.
    expect(sim.selections.length).toBeGreaterThanOrEqual(1); expect(sim.selections.length).toBeLessThanOrEqual(3);
    expect(new Set(sim.selections)).toEqual(new Set(["Placed Order"]));
  }, 20_000);

  it("12. stale elements are re-queried: the control, listbox, header and rows are all replaced during the switch", async () => {
    install({ selector: { home: "Checkout Success", rerenderWhileOpen: true, tableDelayMs: 400 } });
    const firstControl = document.querySelector(".metric-control");
    const firstHeader = document.getElementById("tf-header");
    const result = await injected(target("Placed Order"), weekly);
    expectCapturedUnder(result, "Placed Order");
    expect(firstControl!.isConnected).toBe(false); expect(firstHeader!.isConnected).toBe(false);
    expect(sim.controlNodes.length).toBeGreaterThanOrEqual(3);
    expect(metricStep(result)).toMatchObject({ controlReplaced: true });
  }, 20_000);

  it("13. monthly regression: the same shared normalization with a calendar-month period", async () => {
    install({ period: monthly, selector: { home: "Checkout Success" } });
    const result = await injected(target("Placed Order"), monthly);
    expectCaptured(result, 5, 7); expectCapturedUnder(result, "Placed Order");
    expect(result).toMatchObject({ observedPeriod: { startDate: "2026-11-01", endDate: "2026-11-30" } });
  }, 20_000);

  it("14. weekly regression: exact week Dec 11–17 after the switch", async () => {
    install({ period: weekly, selector: { home: "Checkout Success" } });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7); expectCapturedUnder(result, "Placed Order");
    expect(result).toMatchObject({ observedPeriod: { startDate: "2026-12-11", endDate: "2026-12-17" } });
  }, 20_000);

  it.each([["15. 50% zoom", ZOOM_50], ["16. Windows responsive layout (1407 px, 125% scaling)", WINDOWS_125], ["100% zoom", ZOOM_100]] as const)("%s: normalized and captured identically", async (_name, level) => {
    install({ zoom: level, selector: { home: "Checkout Success" } });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7); expectCapturedUnder(result, "Placed Order");
  }, 20_000);

  it("17 + 18. no client-specific code and no metric name hard-coded in the shared adapter", () => {
    const adapter = prepareDashboardCaptureDocument.toString().toLowerCase();
    for (const forbidden of ["placed order", "checkout success", "ordered product", "xiv7fe", "adept", "club furniture", "steven dann"]) expect(adapter).not.toContain(forbidden);
    const source = readFileSync(resolve(process.cwd(), "src/features/klaviyo-navigation/dashboard-capture.ts"), "utf8").toLowerCase();
    for (const forbidden of ["placed order", "checkout success", "xiv7fe", "adept"]) expect(source).not.toContain(forbidden);
  });

  it("a target without a verified metric fails closed before anything is touched", async () => {
    install({ selector: { home: "Checkout Success" } });
    expect(await injected(DASHBOARD_TARGETS.top_flows, weekly)).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_CONFIGURED" });
    expect(sim.opens).toBe(0);
  });
});

describe("Top performing flows header: columns mapped semantically against the verified metric", () => {
  it("live fixture (Adept Engraving, weekly Dec 11–17): Checkout Success headers resolve semantically and the top 5 flows are captured", async () => {
    install({ selector: { home: "Checkout Success" } });
    const result = await injected(target("Checkout Success"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({
      expectedConversionMetric: "Checkout Success", headerMatched: true, rejectionReason: null,
      observedHeaders: headersFor("Checkout Success"),
      normalizedHeaders: ["flow", "status", "type", "deliveries", "checkout success", "percent change"],
      resolvedColumns: { flow: 0, status: 1, type: 2, deliveries: 3, conversionMetric: 4, percentChange: 5 },
      cardTitle: "Top performing flows", period: { startDate: weekly.startDate, endDate: weekly.endDate },
    });
  }, 20_000);

  it("metric with extra, leading, trailing and non-breaking spaces", async () => {
    install({ selector: { home: "Checkout Success" }, headers: ["Flow", "Status", "Type", "Deliveries", "<span>\u00a0Checkout\u00a0 \n Success </span>", "Percent change"] });
    expectCaptured(await injected(target("  Checkout   Success "), weekly), 5, 7);
  }, 20_000);

  it("nested header text (metric split across elements, plus a nested sort indicator)", async () => {
    install({ selector: { home: "Placed Order" }, headers: ["<span><span>Flow</span></span>", "<div><span>Status</span></div>", "Type", "<span><span>Deliveries</span></span>", "<div><span>Placed</span> <span>Order</span><span aria-hidden=\"true\"></span></div>", "<span>Percent</span> <span>change</span>"] });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ resolvedColumns: { conversionMetric: 4 }, headerMatched: true });
  }, 20_000);

  it("uppercase / lowercase normalization (control and header)", async () => {
    for (const [header, configured] of [["PLACED ORDER", "Placed Order"], ["placed order", "PLACED ORDER"]] as const) {
      install({ selector: { home: header }, headers: ["FLOW", "status", "Type", "DELIVERIES", header, "Percent Change"] });
      expectCaptured(await injected(target(configured), weekly), 5, 7);
      expect(sim.opens).toBe(0);
      removers.splice(0).forEach((remove) => remove()); vi.restoreAllMocks();
    }
  }, 40_000);

  it("structural columns reordered: every column is mapped by its header, never its position", async () => {
    install({ selector: { home: "Placed Order" }, headers: ["Flow", "Placed Order", "Deliveries", "Type", "Status", "Percent change"] });
    document.querySelectorAll("tbody tr").forEach((tr, index) => {
      const row = ADEPT_ROWS[index]!;
      tr.innerHTML = `<td role="cell"><a><span>${row.name}</span></a></td><td role="cell"><span>${row.value}</span></td><td role="cell"><span>${row.deliveries}</span></td><td role="cell"><span>${row.type}</span></td><td role="cell"><span>${row.status}</span></td><td role="cell"><span>${row.change}</span></td>`;
    });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).headerSemantics).toMatchObject({ resolvedColumns: { flow: 0, conversionMetric: 1, deliveries: 2, type: 3, status: 4, percentChange: 5 } });
    expect(selectionOf(result).candidates?.slice(0, 5).every((candidate) => /^(?:Live|Manual)$/.test(candidate.status))).toBe(true);
  }, 20_000);

  it("a metric that is only part of a listed name is never selected (\"Order\" vs \"Placed Order\")", async () => {
    install({ selector: { home: "Placed Order" } });
    expect(await injected(target("Order"), weekly)).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_AVAILABLE" });
    expect(sim.selections).toEqual([]);
  }, 20_000);

  it("missing conversion metric column (control already correct) is rejected and named", async () => {
    install({ selector: { home: "Placed Order" }, headers: ["Flow", "Status", "Type", "Deliveries", "Percent change"] });
    document.querySelectorAll("tbody tr").forEach((tr) => tr.lastElementChild?.previousElementSibling?.remove());
    const result = await injected(target("Placed Order"), weekly, undefined, 2_000);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOWS_CONVERSION_METRIC_MISMATCH", diagnostics: { expectedMetric: "Placed Order", observedMetricHeaders: [] } });
    expect(selectionOf(result).headerSemantics).toMatchObject({ rejectionReason: "metric_missing" });
  }, 20_000);

  it("a header missing a structural column (Type) is not the Top Flows header", async () => {
    install({ selector: { home: "Placed Order" }, headers: ["Flow", "Status", "Channel", "Deliveries", "Placed Order", "Percent change"] });
    const result = await injected(target("Placed Order"), weekly);
    expect(result).toMatchObject({ ok: false, code: "TOP_FLOW_ROWS_NOT_FOUND" });
    expect(selectionOf(result)).toMatchObject({ decision: "no_header", headerSemantics: { expectedConversionMetric: "Placed Order", headerMatched: false, rejectionReason: "structural_columns_missing" } });
  }, 20_000);

  it.each([[1], [4], [5]])("%i flow row(s): captured as-is, never padded", async (count) => {
    install({ rows: ADEPT_ROWS.slice(0, count) });
    expectCaptured(await injected(target("Placed Order"), weekly), count, count);
  }, 20_000);

  it("more than 5 flow rows: exactly the first 5", async () => {
    install();
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 7);
    expect(selectionOf(result).candidates?.map((candidate) => candidate.included)).toEqual([true, true, true, true, true, false, false]);
  }, 20_000);

  it("a structural non-flow row (no flow status) is ignored", async () => {
    install({ rows: ADEPT_ROWS.slice(0, 3), extraRowHtml: `<tr><td role="cell"><span>Total</span></td><td role="cell"></td><td role="cell"></td><td role="cell"><span>1,278</span></td><td role="cell"><span>$789.57</span></td><td role="cell"></td></tr>` });
    expectCaptured(await injected(target("Placed Order"), weekly), 3, 3);
  }, 20_000);

  it("a card showing another period is never captured", async () => {
    install({ period: monthly });
    expect((await injected(target("Placed Order"), weekly)).ok).toBe(false);
  }, 30_000);

  it("Top Flows keeps Klaviyo's native order (DOM order), never re-ranked by value", async () => {
    install({ rows: [ADEPT_ROWS[3]!, ADEPT_ROWS[0]!, ADEPT_ROWS[2]!, ADEPT_ROWS[1]!, ADEPT_ROWS[5]!, ADEPT_ROWS[4]!] });
    const result = await injected(target("Placed Order"), weekly);
    expectCaptured(result, 5, 6);
    expect(selectionOf(result).candidates?.map((candidate) => [candidate.rank, candidate.included])).toEqual([[1, true], [2, true], [3, true], [4, true], [5, true], [6, false]]);
  }, 20_000);
});
