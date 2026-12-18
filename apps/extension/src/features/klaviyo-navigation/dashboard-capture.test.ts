import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalDashboardScreenshotTypes, DASHBOARD_TARGETS, dashboardTargetFor, isCanonicalDashboardScreenshotType, prepareDashboardCaptureDocument } from "./dashboard-capture.js";
import { installRangeCalendar, type RangeCalendarOptions } from "./test-support/range-calendar.js";

const period = { startDate: "2026-07-01", endDate: "2026-07-31", previousStartDate: "2026-06-01", previousEndDate: "2026-06-30" };
// These fixtures show the conversion column of a client whose verified conversion metric is "Placed Order".
const PLACED_ORDER_TOP_FLOWS = dashboardTargetFor("top_flows", { conversionMetric: "Placed Order" });
const PLACED_ORDER_OVERVIEW = dashboardTargetFor("overview", { conversionMetric: "Placed Order" });

function rect(left = 10, top = 20, width = 900, height = 532): DOMRect {
  return { x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

function installBounds(): void {
  if (!("scrollIntoView" in HTMLElement.prototype)) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.id === "summary-heading" || this.id === "flows-heading") return rect(10, 20, 900, 46);
    if (this.id === "summary-card") return rect(10, 20, 900, 532);
    if (this.id === "flows-card") return rect(10, 20, 900, 700);
    if (this.id === "div-flows-card") return rect(10, 20, 900, 700);
    if (this.id === "replacement-flows-card") return rect(30, 30, 900, 520);
    if (this.tagName === "THEAD" || (this.tagName === "TR" && this.parentElement?.tagName === "THEAD")) return this.closest("#replacement-flows-card") ? rect(30, 160, 900, 30) : rect(10, 150, 900, 30);
    if (this.dataset.flowRow) return this.closest("#replacement-flows-card")
      ? rect(30, 210 + Number(this.dataset.flowRow) * 50, 900, 40)
      : rect(10, 200 + Number(this.dataset.flowRow) * 50, 900, 40);
    if (this.dataset.divFlowRow) return rect(10, 200 + Number(this.dataset.divFlowRow) * 50, 900, 40);
    return rect(0, 0, 8, 8);
  });
}

function summaryCard(range: string): string {
  return `<section id="summary-card" role="region"><div><h2 id="summary-heading">Business performance summary</h2></div><p>${range}</p><div>Total revenue</div><div>Attributed revenue</div><div>Attributed revenue breakdown</div><div>Per recipient</div><div>Campaigns</div><div>Flows</div><div>Email</div><div>Text message</div></section>`;
}
function flowsCard(range: string, id = "flows-card", headingId = "flows-heading", count = 1): string {
  const rows = Array.from({ length: count }, (_, index) => `<tr data-flow-row="${index}"><td>Flow ${index + 1}</td><td>Live</td><td>${100 - index}</td></tr>`).join("");
  return `<section id="${id}" role="region"><div><h2 id="${headingId}">Top performing flows</h2></div><p>${range}</p><table><thead><tr><th><span>Flow</span></th><th><span>Status</span></th><th><span>Type</span></th><th><span>Deliveries</span></th><th><span>Placed</span> <span>Order</span></th><th><span>Percent</span> <span>change</span></th></tr></thead><tbody>${rows}</tbody></table></section>`;
}
function divFlowsCard(range: string, count: number): string {
  const rows = Array.from({ length: count }, (_, index) => `<div data-div-flow-row="${index}"><a href="#flow-${index}">Flow ${index + 1}</a><span>Live</span><span>Email</span><span>${100 - index}</span><span>${index + 1}</span><span>+${index + 1}%</span></div>`).join("");
  return `<section id="div-flows-card" role="region"><div><h2 id="flows-heading">Top performing flows</h2></div><p>${range}</p><div data-flow-header><span>Flow</span><span>Status</span><span>Type</span><span>Deliveries</span><span>Placed</span><span>Order</span><span>Percent</span><span>change</span></div>${rows}</section>`;
}
function dashboard(range = "Jul 1, 2026 – Jul 31, 2026 compared to previous period", flowRowCount = 1): void {
  window.history.replaceState({}, "", "/dashboard");
  document.body.innerHTML = `<main><header><span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>${range}</p></header>${summaryCard(range)}${flowsCard(range, "flows-card", "flows-heading", flowRowCount)}</main>`;
  installBounds();
}
function siblingRangeDashboard(range: string): void {
  dashboard(range);
  document.querySelector("header")!.innerHTML = `<span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>${range}</p>`;
}
function dashboardWithDivFlows(range = "Jul 1, 2026 – Jul 31, 2026 compared to previous period", count = 10): void {
  window.history.replaceState({}, "", "/dashboard");
  document.body.innerHTML = `<main><header><span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>${range}</p></header><nav><a href="#sidebar-flows">Flows</a></nav>${summaryCard(range)}${divFlowsCard(range, count)}</main>`;
  installBounds();
}

afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; window.history.replaceState({}, "", "/"); });

describe("Klaviyo home dashboard semantic capture adapter", () => {
  it("selects the full Business performance summary card rather than its heading strip", async () => {
    dashboard();
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: true, targetRect: { width: 900, height: 532, stageTimingsMs: { pageReadyMs: expect.any(Number), periodSetMs: expect.any(Number), cardResolveMs: expect.any(Number), contentReadyMs: expect.any(Number), totalMs: expect.any(Number) } }, observedPeriod: { startDate: period.startDate, endDate: period.endDate } });
  });

  // Regression (runs 67311d57, 08be2f58): a short viewport whose dashboard scrolls inside its own container; the card sits
  // below the fold after the one-off scroll. It must be moved into the visible area, not waited on until it fails.
  it("re-positions an Overview card left below the fold of an internal scroll container", async () => {
    dashboard();
    const main = document.querySelector("main")!;
    const scroller = document.createElement("div"); scroller.id = "scroller"; scroller.style.overflowY = "auto";
    main.replaceWith(scroller); scroller.append(main);
    let scrollTop = 0; const top = 1_000;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = Math.max(0, Math.min(value, 3_000)); } });
    const original = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.id === "scroller") return rect(0, 120, window.innerWidth, window.innerHeight - 120);
      if (this.id === "summary-heading") return rect(10, top - scrollTop, 900, 46);
      if (this.id === "summary-card") return rect(10, top - scrollTop, 900, 532);
      return original.call(this);
    });
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
    expect(result.ok ? "ok" : `${result.code}: ${JSON.stringify((result as { diagnostics?: Record<string, unknown> }).diagnostics?.positioning)}`).toBe("ok");
    if (!result.ok) return;
    expect(scrollTop).toBeGreaterThan(0);
    expect(result.targetRect.y).toBeGreaterThanOrEqual(120);
    expect(result.targetRect.y + result.targetRect.height).toBeLessThanOrEqual(window.innerHeight);
  }, 20_000);

  it("returns redacted failure diagnostics when Chrome runs the helper as a self-contained serialized function", async () => {
    window.history.replaceState({}, "", "/not-a-klaviyo-report");
    document.body.innerHTML = `<main><h1>Loading</h1><button aria-label="Time period">Time period</button></main>`;
    const serialized = new Function("target", "expected", `return (${prepareDashboardCaptureDocument.toString()})(target, expected);`) as typeof prepareDashboardCaptureDocument;
    await expect(serialized(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "DASHBOARD_NOT_FOUND", diagnostics: { expectedSourceIdentity: "klaviyo-home|business-performance-summary|default", currentUrl: expect.stringContaining("/not-a-klaviyo-report"), headings: expect.any(Array), visibleControls: expect.any(Array), pageHtml: expect.any(String) } });
  });

  it("waits for the Overview SPA card data after the date controls appear", async () => {
    dashboard();
    document.querySelector("#summary-card")!.innerHTML = `<h2 id="summary-heading">Business performance summary</h2><div data-asc="Spinner" aria-label="Loading"></div>`;
    window.setTimeout(() => {
      document.querySelector("#summary-card")!.innerHTML = `<h2 id="summary-heading">Business performance summary</h2><p>Jul 1, 2026 – Jul 31, 2026</p><div>Total revenue</div><div>Attributed revenue</div><div>Attributed revenue breakdown</div><div>Per recipient</div><div>Campaigns</div><div>Flows</div><div>Email</div><div>Text message</div>`;
    }, 80);
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: true, targetRect: { width: 900, height: 532 } });
  });

  it("captures through row five, not row six, when ten Top Flows rows are rendered", async () => {
    dashboard(undefined, 10);
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { x: 10, y: 20, width: 900, height: 420, availableRowCount: 10, includedRowCount: 5 } });
    if (!result.ok) throw new Error("Expected a Top Flows target.");
    expect(result.targetRect.y).toBeLessThanOrEqual(document.querySelector<HTMLElement>("#flows-heading")!.getBoundingClientRect().top);
    expect(result.targetRect.y).toBeLessThanOrEqual(document.querySelector<HTMLElement>("thead")!.getBoundingClientRect().top);
    expect(result.targetRect.y + result.targetRect.height).toBeGreaterThanOrEqual(document.querySelector<HTMLElement>('[data-flow-row="4"]')!.getBoundingClientRect().bottom);
    expect(result.targetRect.y + result.targetRect.height).toBeLessThan(document.querySelector<HTMLElement>('[data-flow-row="5"]')!.getBoundingClientRect().top);
  });


  it.each([[6, 5], [5, 5], [4, 4], [3, 3], [1, 1]])("with %i usable rows, automatically captures exactly %i rows and reports the real count", async (available, included) => {
    dashboard(undefined, available);
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { y: 20, height: 170 + 50 * included, availableRowCount: available, includedRowCount: included } });
    if (!result.ok) throw new Error("Expected a Top Flows target.");
    const bottom = result.targetRect.y + result.targetRect.height;
    expect(document.querySelector<HTMLElement>(`[data-flow-row="${included - 1}"]`)!.getBoundingClientRect().bottom).toBe(bottom);
    // Never invents rows: nothing beyond the last real row is included.
    expect(document.querySelectorAll("#flows-card tbody tr")).toHaveLength(available);
    if (available > included) expect(document.querySelector<HTMLElement>(`[data-flow-row="${included}"]`)!.getBoundingClientRect().top).toBeGreaterThan(bottom);
  });

  it("fails closed with a typed no-data result when the card header renders but zero usable rows exist", async () => {
    dashboard(undefined, 0);
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOWS_NO_DATA" });
  });

  it("counts a Manual flow ranked inside the top five, so the crop never shows a sixth flow", async () => {
    dashboard(undefined, 7);
    document.querySelector('#flows-card [data-flow-row="4"]')!.children[1]!.textContent = "Manual";
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { height: 420, availableRowCount: 7, includedRowCount: 5 } });
    if (!result.ok) throw new Error("Expected a Top Flows target.");
    expect(result.targetRect.y + result.targetRect.height).toBeLessThan(document.querySelector<HTMLElement>('[data-flow-row="5"]')!.getBoundingClientRect().top);
  });

  it("fails closed when a Draft flow sits between the counted top flows instead of painting a flow it does not count", async () => {
    dashboard(undefined, 7);
    document.querySelector('#flows-card [data-flow-row="2"]')!.children[1]!.textContent = "Draft";
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOWS_NON_QUALIFYING_ROW_IN_VIEW" });
  });

  it("does not count non-Live rows as usable flows", async () => {
    dashboard(undefined, 4);
    document.querySelectorAll("#flows-card tbody tr").forEach((row) => { row.children[1]!.textContent = "Draft"; });
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOWS_NO_DATA" });
  });

  it("treats Klaviyo Home Top performing flows (default view) as canonical with a five-row limit", () => {
    expect(canonicalDashboardScreenshotTypes).toEqual(["overview", "top_flows"]);
    expect(isCanonicalDashboardScreenshotType("top_flows")).toBe(true);
    expect(DASHBOARD_TARGETS.top_flows).toMatchObject({ sectionKey: "top_flows", semanticCard: "top-performing-flows", heading: "Top performing flows", sourceIdentity: "klaviyo-home|top-performing-flows|default", rowLimit: 5 });
  });

  it("rejects Top Flows from the retired Business Review route and a Business Review-style flow card on Home", async () => {
    dashboard(undefined, 10);
    window.history.replaceState({}, "", "/analytics/dashboards/01HWZSHD83RW7CYWQ6EVVQD2BK");
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "DASHBOARD_NOT_FOUND" });
    vi.restoreAllMocks(); dashboard(undefined, 10);
    document.querySelector("#flows-heading")!.textContent = "Flow Performance Summary";
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_PERFORMING_FLOWS_NOT_FOUND" });
  });

  it("requires the Top performing flows card itself to show the exact report month", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      dashboard(undefined, 10);
      document.querySelector("#flows-card p")!.textContent = "Jun 1, 2026 – Jun 30, 2026";
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", diagnostics: { periodSetting: { cardPeriodText: expect.stringContaining("Jun 1, 2026 – Jun 30, 2026") } } });
    } finally { vi.useRealTimers(); }
  });

  it("never grows the card to the page when the control shows the month before the card re-renders (run 0c2c6035)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      dashboard("Jul 1, 2026 – Jul 31, 2026 compared to previous period");
      document.querySelector("#summary-card p")!.textContent = "Jun 1, 2026 – Jun 30, 2026";
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
      // Klaviyo re-renders the card 2 s later; only then may it be measured.
      window.setTimeout(() => { document.querySelector("#summary-card p")!.textContent = "Jul 1, 2026 – Jul 31, 2026"; }, 2_000);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toMatchObject({ ok: true, targetRect: { width: 900, height: 532 } });
    } finally { vi.useRealTimers(); }
  });

  it("refuses a card candidate that holds the Time period control or another Home card", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      dashboard("Jul 1, 2026 – Jul 31, 2026 compared to previous period");
      // No card-level subtitle range at all: only the page-level control region shows the month.
      document.querySelector("#summary-card p")!.remove();
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
    } finally { vi.useRealTimers(); }
  });

  it("requires the Top performing flows table header", async () => {
    dashboard(undefined, 10);
    document.querySelector("#flows-card thead")!.remove();
    document.querySelector("#flows-card p")!.insertAdjacentHTML("afterend", "<span>Flow</span><span>Status</span><span>Deliveries</span>");
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOW_ROWS_NOT_FOUND" });
  });

  it("never clicks a flow name or opens Flow Builder while preparing Top Flows", async () => {
    dashboardWithDivFlows(undefined, 10);
    const clicked = vi.fn();
    document.querySelectorAll("#div-flows-card a").forEach((link) => link.addEventListener("click", (event) => { event.preventDefault(); clicked(); }));
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: true, targetRect: { includedRowCount: 5 } });
    expect(clicked).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("discovers a non-native div flow list from split semantic header labels and linked live rows", async () => {
    dashboardWithDivFlows(undefined, 10);
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { x: 10, y: 20, width: 900, height: 420, availableRowCount: 10, includedRowCount: 5 } });
    if (!result.ok) throw new Error("Expected a div-based Top Flows target.");
    expect(result.targetRect.y + result.targetRect.height).toBeLessThan(document.querySelector<HTMLElement>('[data-div-flow-row="5"]')!.getBoundingClientRect().top);
  });

  it("never treats an unrelated sidebar Flows link as a card row", async () => {
    dashboardWithDivFlows(undefined, 0);
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOWS_NO_DATA" });
  });

  it("rejects a heading-sized semantic card without creating a capture target", async () => {
    dashboard();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      return this.id === "summary-card" || this.id === "summary-heading" ? rect(10, 20, 900, 46) : rect(10, 20, 900, 440);
    });
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "TARGET_BOUNDS_INVALID" });
  });

  it("rejects the dashboard root and chooses the smaller valid semantic card", async () => {
    dashboard();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.tagName === "MAIN") return rect(0, 0, 1200, 780);
      if (this.id === "summary-heading") return rect(10, 20, 900, 46);
      if (this.id === "summary-card") return rect(10, 20, 900, 532);
      return rect(10, 20, 900, 440);
    });
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: true, targetRect: { width: 900, height: 532 } });
  });

  it("requires the summary's complete semantic evidence, not just its heading", async () => {
    dashboard();
    document.querySelector("#summary-card")!.textContent = "Business performance summary Jul 1, 2026 - Jul 31, 2026 Total revenue";
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "BUSINESS_PERFORMANCE_SUMMARY_NOT_FOUND" });
  });

  it("accepts only /dashboard, never the old Business Review or another Klaviyo route", async () => {
    dashboard();
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: true });
    window.history.replaceState({}, "", "/analytics/dashboards/business-review");
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "DASHBOARD_NOT_FOUND" });
    window.history.replaceState({}, "", "/campaigns");
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "DASHBOARD_NOT_FOUND" });
  });

  it.each([
    "Jul 1, 2026 - Jul 31, 2026 compared to previous period",
    "Jul 1, 2026 – Jul 31, 2026 compared to previous period",
    "Jul 1, 2026 — Jul 31, 2026 compared to previous period",
    " Jul 1, 2026\n - Jul 31, 2026 compared to previous period ",
    "<span>Jul 1, 2026 - Jul 31, 2026</span><span> compared to previous period</span>",
  ])("verifies the date range beside Time period: %s", async (range) => {
    siblingRangeDashboard(range);
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: true });
  });

  /**
   * Klaviyo's live Home picker (runs 3cd784cd/e3ed5679): a "Time period" select ("Last 30 days") whose listbox
   * offers Custom; Start Date/End Date fields painted only for Custom; a comparison section; Apply/Cancel. The
   * closed picker stays in the DOM, hidden, with stale field values — here deliberately the expected month.
   */
  function liveHomePicker(applyWorks = true): { committed: () => string[]; cancelled: () => boolean } {
    dashboard("Jun 2, 2026 - Jul 2, 2026 compared to previous period");
    let committed: string[] = []; let cancelled = false;
    const picker = document.createElement("div"); picker.setAttribute("role", "dialog"); picker.style.display = "none";
    picker.innerHTML = `<label>Time period</label><button id="tp" aria-haspopup="listbox">Last 30 days</button>
      <div id="range" style="display:none"><span>Date range</span><input placeholder="Start Date" value="Jul 01, 2026" /><input placeholder="End Date" value="Jul 31, 2026" /></div>
      <label>Comparison period</label><button aria-haspopup="listbox">Previous period</button>
      <div style="display:none"><span>Date range</span><input placeholder="Start Date" value="May 31, 2026" /><input placeholder="End Date" value="Jun 30, 2026" /></div>
      <button id="apply">Apply</button><button id="cancel">Cancel</button>`;
    document.querySelector("header")!.append(picker);
    const close = () => { picker.style.display = "none"; document.getElementById("options")?.remove(); };
    document.querySelector("[aria-label='Time period']")!.addEventListener("click", () => { picker.style.display = ""; });
    picker.querySelector("#tp")!.addEventListener("click", () => {
      const list = document.createElement("ul"); list.id = "options"; list.setAttribute("role", "listbox");
      list.innerHTML = `<li role="option">Last 30 days</li><li role="option">Last month</li><li role="option">Custom</li>`;
      list.lastElementChild!.addEventListener("click", () => { picker.querySelector("#tp")!.textContent = "Custom"; (picker.querySelector("#range") as HTMLElement).style.display = ""; for (const input of Array.from(picker.querySelectorAll<HTMLInputElement>("#range input"))) input.value = ""; list.remove(); });
      document.body.append(list);
    });
    for (const input of Array.from(picker.querySelectorAll<HTMLInputElement>("#range input"))) input.addEventListener("focusout", () => { committed = Array.from(picker.querySelectorAll<HTMLInputElement>("#range input")).map((field) => field.value); });
    picker.querySelector("#cancel")!.addEventListener("click", () => { cancelled = true; close(); });
    picker.querySelector("#apply")!.addEventListener("click", () => {
      const applied = committed.join(" - "); close();
      // Klaviyo refetches before re-rendering the region and cards.
      if (applyWorks && applied === "Jul 01, 2026 - Jul 31, 2026") window.setTimeout(() => {
        document.querySelector("header p")!.textContent = "Jul 1, 2026 - Jul 31, 2026 compared to previous period";
        document.querySelector("#summary-card p")!.textContent = "Jul 1, 2026 - Jul 31, 2026";
      }, 1_500);
    });
    return { committed: () => committed, cancelled: () => cancelled };
  }

  it("chooses Custom in Klaviyo's Time period select, types the month in the field's format, and waits for the re-render", async () => {
    const home = liveHomePicker();
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
    expect(outcome.ok ? "ok" : `${outcome.code}: ${JSON.stringify(outcome.diagnostics?.periodSetting)}`).toBe("ok");
    expect(home.committed()).toEqual(["Jul 01, 2026", "Jul 31, 2026"]);
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: "2026-07-01", endDate: "2026-07-31" } });
    expect(document.querySelector<HTMLElement>("[role=dialog]")!.style.display).toBe("none");
  });

  it("never accepts the expected month from the closed picker's hidden fields, and cancels the picker when Apply fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      const home = liveHomePicker(false);
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
      await vi.advanceTimersByTimeAsync(40_000);
      await expect(result).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", diagnostics: { periodSetting: {
        regionBefore: expect.stringContaining("Jun 2, 2026 - Jul 2, 2026"), dialogFound: true, timePeriodSelect: "Last 30 days", customChosen: true, valuesAfterSet: ["Jul 01, 2026", "Jul 31, 2026"],
        applyFound: true, applyClicked: true, dialogClosed: true, regionAfter: expect.stringContaining("Jun 2, 2026 - Jul 2, 2026"), pickerDismissed: true,
      } } });
      expect(home.cancelled()).toBe(false);
      expect(document.querySelector<HTMLElement>("[role=dialog]")!.style.display).toBe("none");
    } finally { vi.useRealTimers(); }
  });

  it("rejects the false PASS of run 3cd784cd: an open popover's text never proves the period of a rolling-range card", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      dashboard("Jun 2, 2026 - Jul 2, 2026 compared to previous period");
      // As live: the popover sits right after the Time period button and the card heading, before the painted ranges.
      const popover = `<div data-popper-placement="bottom"><span>Date range</span><span>Jul 1, 2026 - Jul 31, 2026</span></div>`;
      document.querySelector("[aria-label='Time period']")!.insertAdjacentHTML("afterend", popover);
      document.getElementById("summary-heading")!.insertAdjacentHTML("afterend", popover);
      document.querySelector("#summary-card p")!.textContent = "Jun 2, 2026 - Jul 2, 2026";
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period, 50, 50);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
    } finally { vi.useRealTimers(); }
  });

  it("closes a picker with Cancel when a period step fails while it is open, so no later capture is covered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      const home = liveHomePicker();
      document.getElementById("apply")!.remove();
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period);
      await vi.advanceTimersByTimeAsync(40_000);
      await expect(result).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", diagnostics: { periodSetting: { applyFound: false, pickerDismissed: true } } });
      expect(home.cancelled()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("re-queries a React-replaced card after Apply and measures the replacement", async () => {
    dashboard("Jun 1, 2026 - Jun 30, 2026 compared to previous period");
    document.querySelector("[aria-label='Time period']")!.addEventListener("click", () => {
      const dialog = document.createElement("div"); dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-label", "Time period");
      dialog.innerHTML = `<input aria-label="Start date" value="Jun 1, 2026" /><input aria-label="End date" value="Jun 30, 2026" /><button>Apply</button>`;
      dialog.querySelector("button")!.addEventListener("click", () => {
        document.querySelector("header")!.innerHTML = `<span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>Jul 1, 2026 - Jul 31, 2026 compared to previous period</p>`;
        document.querySelector("#flows-card")!.outerHTML = flowsCard("Jul 1, 2026 - Jul 31, 2026", "replacement-flows-card", "replacement-flows-heading", 6);
        dialog.remove();
      });
      document.body.append(dialog);
    });
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: true, targetRect: { x: 30, y: 30, width: 900, height: 420, availableRowCount: 6, includedRowCount: 5 } });
  });

  it("fails closed for wrong or partial dates, missing cards, invisible targets, and unstable layout", async () => {
    for (const range of ["Jun 1, 2026 - Jun 30, 2026", "Jul 1, 2026", "No selected period"]) {
      siblingRangeDashboard(range);
      await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period, 1, 50)).resolves.toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
      vi.restoreAllMocks();
    }
    dashboard(); document.getElementById("summary-card")!.remove();
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "BUSINESS_PERFORMANCE_SUMMARY_NOT_FOUND" });
    vi.restoreAllMocks(); dashboard(); document.getElementById("flows-card")!.remove();
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_PERFORMING_FLOWS_NOT_FOUND" });
    vi.restoreAllMocks(); dashboard(); vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => rect(0, -4));
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "TARGET_NOT_VISIBLE" });
    vi.restoreAllMocks(); dashboard(); let frames = 0;
    const requestFrame = window.requestAnimationFrame.bind(window);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frames += 1; return requestFrame(callback); });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // The card itself moves on every rendered frame.
      return this.id === "summary-heading" ? rect(10, 20, 900, 46) : this.id === "summary-card" ? rect(frames % 2 ? 10 : 11, 20, 900, 532) : rect(0, 0, 8, 8);
    });
    await expect(prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period)).resolves.toMatchObject({ ok: false, code: "TARGET_LAYOUT_NOT_STABLE" });
  });

  it("returns redacted DOM, visible controls, loading, and date evidence when target proof fails", async () => {
    siblingRangeDashboard("Jun 1, 2026 – Jun 30, 2026");
    document.querySelector("main")!.insertAdjacentHTML("beforeend", "<p>Contact person@example.com</p>");
    const result = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, period, 1, 50);
    expect(result).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", diagnostics: { expectedSemanticCard: "Business performance summary", expectedPeriod: { startDate: period.startDate, endDate: period.endDate }, currentUrl: "https://www.klaviyo.com/dashboard" } });
    if (result.ok || !result.diagnostics) throw new Error("Expected redacted dashboard diagnostics.");
    expect(result.diagnostics.pageHtml).toContain("[redacted-email]");
    expect(result.diagnostics.pageHtml).not.toContain("person@example.com");
    expect(result.diagnostics).toHaveProperty("visibleControls");
    expect(result.diagnostics).toHaveProperty("loading");
    expect(result.diagnostics).toHaveProperty("usableRowCount");
  });
});

/**
 * Reproduces Klaviyo Home's current Top performing flows layout: CSS-grid rows
 * rendered as `display: contents` (no box of their own) inside a content wrapper
 * that is narrower than the table it paints. Geometry mirrors the live capture.
 */
describe("Top performing flows with display:contents grid rows", () => {
  const WRAPPER = { left: 412, width: 1198 }; const TABLE = { left: 460, width: 1212 };
  function gridDashboard(rowCount: number): void {
    window.history.replaceState({}, "", "/dashboard");
    const rows = Array.from({ length: rowCount }, (_, index) => `<div style="display: contents" data-grid-row="${index}"><div data-cell="${index}"><a href="#flow-${index}">Flow ${index + 1}</a><span>Trigger ${index + 1}</span></div><div data-cell="${index}"><span>Live</span></div><div data-cell="${index}"><span>Email</span></div><div data-cell="${index}"><span>${1000 + index}</span></div><div data-cell="${index}"><span>$${(rowCount - index) * 100}.00</span><span>$1.00 / recipient</span></div><div data-cell="${index}"><span>↓ ${index + 1}%</span></div></div>`).join("");
    document.body.innerHTML = `<main><header><span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>Jul 1, 2026 – Jul 31, 2026 compared to previous period</p></header>
      <section id="grid-flows-card"><div><h2 id="grid-flows-heading">Top performing flows</h2><p>Jul 1, 2026 - Jul 31, 2026</p><button>View all flows</button></div>
      <div id="grid-table" style="display: grid"><div id="grid-header"><span>Flow</span><span>Status</span><span>Type</span><span>Deliveries</span><span>Placed Order</span><span>Percent change</span></div>${rows}</div></section></main>`;
    // The live viewport the failure was captured in.
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1790); vi.spyOn(window, "innerHeight", "get").mockReturnValue(1586);
    if (!("scrollIntoView" in HTMLElement.prototype)) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.id === "grid-flows-card") return rect(WRAPPER.left, 100, WRAPPER.width, 120 + rowCount * 56);
      if (this.id === "grid-flows-heading") return rect(TABLE.left, 110, 300, 30);
      if (this.id === "grid-table") return rect(TABLE.left, 180, TABLE.width, 40 + rowCount * 56);
      if (this.id === "grid-header") return rect(TABLE.left, 180, TABLE.width, 40);
      if (this.dataset.gridRow !== undefined) return rect(0, 0, 0, 0);
      const cell = this.closest<HTMLElement>("[data-cell]");
      if (cell) return rect(TABLE.left, 220 + Number(cell.dataset.cell) * 56, TABLE.width, 56);
      if (this.closest("header")) return rect(16, 16, 160, 32);
      return rect(0, 0, 0, 0);
    });
  }
  /** Chrome's executeScript({ func }) keeps only the function source. */
  const injected = new Function("target", "expected", `return (${prepareDashboardCaptureDocument.toString()})(target, expected);`) as typeof prepareDashboardCaptureDocument;

  it.each([[9, 5], [5, 5], [3, 3], [1, 1]])("counts %i real rows (not their shared container) and keeps the first %i", async (available, included) => {
    gridDashboard(available);
    const result = await injected(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { availableRowCount: available, includedRowCount: included } });
    if (!result.ok) return;
    expect(result.targetRect.y + result.targetRect.height).toBe(220 + included * 56);
  });

  it("crops the painted table width, not the narrower wrapper box", async () => {
    gridDashboard(9);
    const result = await injected(PLACED_ORDER_TOP_FLOWS, period);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetRect.x).toBe(WRAPPER.left);
    expect(result.targetRect.x + result.targetRect.width).toBe(TABLE.left + TABLE.width);
  });

  it("still fails closed with zero usable rows", async () => {
    gridDashboard(0);
    await expect(injected(PLACED_ORDER_TOP_FLOWS, period)).resolves.toMatchObject({ ok: false, code: "TOP_FLOWS_NO_DATA" });
  });
});

/** Live run 7e2beafa: the only structured row was one wrapper spanning every flow row. */
describe("Top performing flows inside a single wrapper row", () => {
  function wrappedDashboard(rowCount: number): void {
    window.history.replaceState({}, "", "/dashboard");
    const rows = Array.from({ length: rowCount }, (_, index) => `<div data-wrapped-row="${index}"><a href="#flow-${index}">Flow ${index + 1}</a><span>Live</span><span>Email</span><span>${1000 + index}</span><span>$${(rowCount - index) * 100}.00</span><span>↓ ${index + 1}%</span></div>`).join("");
    document.body.innerHTML = `<main><header><span>Conversion metric</span><button aria-haspopup="listbox">Placed Order</button><button aria-label="Time period">Time period</button><p>Jul 1, 2026 – Jul 31, 2026 compared to previous period</p></header>
      <section id="wrapped-flows-card"><div><h2 id="wrapped-flows-heading">Top performing flows</h2><p>Jul 1, 2026 - Jul 31, 2026</p></div>
      <table><thead><tr><th>Flow</th><th>Status</th><th>Type</th><th>Deliveries</th><th>Placed Order</th><th>Percent change</th></tr></thead><tbody><tr id="wrapper-row"><td>${rows}</td><td>Live</td></tr></tbody></table></section></main>`;
    if (!("scrollIntoView" in HTMLElement.prototype)) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.id === "wrapped-flows-card") return rect(10, 20, 900, 200 + rowCount * 56);
      if (this.id === "wrapped-flows-heading") return rect(10, 30, 300, 30);
      if (this.tagName === "THEAD" || (this.tagName === "TR" && this.parentElement?.tagName === "THEAD")) return rect(10, 150, 900, 30);
      if (this.id === "wrapper-row" || this.tagName === "TD") return rect(10, 180, 900, rowCount * 56);
      const row = this.closest<HTMLElement>("[data-wrapped-row]");
      if (row) return rect(10, 180 + Number(row.dataset.wrappedRow) * 56, 900, 56);
      if (this.closest("header")) return rect(16, 16, 160, 32);
      return rect(0, 0, 0, 0);
    });
  }
  const injected = new Function("target", "expected", `return (${prepareDashboardCaptureDocument.toString()})(target, expected);`) as typeof prepareDashboardCaptureDocument;

  it.each([[9, 5], [4, 4], [1, 1]])("counts each of %i flows instead of the wrapper and includes %i", async (available, included) => {
    wrappedDashboard(available);
    const result = await injected(PLACED_ORDER_TOP_FLOWS, period);
    expect(result).toMatchObject({ ok: true, targetRect: { availableRowCount: available, includedRowCount: included } });
    if (result.ok) expect(result.targetRect.y + result.targetRect.height).toBe(180 + included * 56);
  });

  it("records geometry-only layout evidence for diagnosis", async () => {
    wrappedDashboard(9);
    const result = await injected(PLACED_ORDER_TOP_FLOWS, period);
    expect(result.ok && result.targetRect.layoutEvidence).toMatchObject({ window: { innerWidth: expect.any(Number) }, card: { tag: "section", links: 9 }, structuredRows: { count: 1 } });
    expect(JSON.stringify(result.ok ? result.targetRect.layoutEvidence : null)).not.toContain("Flow 1");
  });

  it("injects the same period parser as the unit-tested Campaigns parser", async () => {
    const { readFileSync } = await import("node:fs"); const { resolve } = await import("node:path");
    const read = (file: string) => readFileSync(resolve(process.cwd(), `src/features/klaviyo-navigation/${file}`), "utf8");
    const exported = (() => { const source = read("campaigns-capture.ts"); const start = source.indexOf("export function parseCampaignPeriodText("); return source.slice(start, source.indexOf("export function visibleCampaignPeriodText(", start)).trimEnd().replace(/^export /, ""); })();
    const injected = (() => { const source = read("dashboard-capture.ts"); const start = source.indexOf("        function parseCampaignPeriodText("); return source.slice(start, source.indexOf("        const hasExpectedPeriod = ", start)).trimEnd().replace(/^ {8}/gm, ""); })();
    expect(injected.startsWith("function parseCampaignPeriodText(")).toBe(true);
    expect(injected).toBe(exported);
  });
});

/**
 * The report month is the single source of truth (run c3d31628, Club Furniture April 2026): Klaviyo Home was left on
 * a Custom Sep 1–30 range by the September report, its date fields reverted every programmatic value write, and the
 * old adapter clicked Apply on the unchanged September values. These pages start on whatever range an earlier report
 * left and must end on the report's own month — or fail closed without Apply and without a capture target.
 */
describe("report month reconciliation from any leftover Klaviyo Home range", () => {
  const monthPeriod = (start: string, end: string, previousStart: string, previousEnd: string) => ({ startDate: start, endDate: end, previousStartDate: previousStart, previousEndDate: previousEnd });
  const april = monthPeriod("2026-04-01", "2026-04-30", "2026-03-01", "2026-03-31");
  const september = monthPeriod("2026-09-01", "2026-09-30", "2026-08-01", "2026-08-31");
  const short = (iso: string, padded: boolean) => { const text = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`)); return padded ? text.replace(/ (\d),/, " 0$1,") : text; };
  const rangeText = (from: { startDate: string; endDate: string }) => `${short(from.startDate, false)} - ${short(from.endDate, false)} compared to previous period`;
  const originalExecCommand = document.execCommand;
  afterEach(() => { document.execCommand = originalExecCommand; });

  /**
   * Klaviyo Home left on a Custom range. `fields`: "controlled" reverts programmatic writes (live), "plain" accepts
   * them, "frozen" accepts nothing. `afterApply` decides what Klaviyo renders for the committed values.
   */
  function homeLeftOn(left: { startDate: string; endDate: string }, options: { fields?: "controlled" | "plain" | "frozen"; afterApply?: (committed: string[]) => string | null; revertAfterMs?: number } = {}) {
    dashboard(rangeText(left));
    const fieldsMode = options.fields ?? "controlled";
    const state = [short(left.startDate, true), short(left.endDate, true)];
    let committed = [...state]; let applyClicks = 0;
    const picker = document.createElement("div"); picker.setAttribute("role", "dialog"); picker.style.display = "none";
    picker.innerHTML = `<label>Time period</label><button id="tp" aria-haspopup="listbox">Custom</button>
      <div id="range"><span>Date range</span><input placeholder="Start Date" value="${state[0]}" /><input placeholder="End Date" value="${state[1]}" /></div>
      <label>Comparison period</label><button aria-haspopup="listbox">Previous period</button>
      <button id="apply">Apply</button><button id="cancel">Cancel</button>`;
    document.querySelector("header")!.append(picker);
    const inputs = Array.from(picker.querySelectorAll<HTMLInputElement>("#range input"));
    const setNative = (input: HTMLInputElement, value: string) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    inputs.forEach((input, index) => {
      // A controlled field keeps its own state: only typing (insertText) changes it; anything else is re-rendered back.
      input.addEventListener("input", (event) => {
        const typed = event instanceof InputEvent && (event.inputType === "insertText" || event.inputType === "deleteContentBackward");
        if (fieldsMode === "plain" || (fieldsMode === "controlled" && typed)) state[index] = input.value; else setNative(input, state[index]!);
      });
      input.addEventListener("focusout", () => { committed = [...state]; });
    });
    document.execCommand = ((command: string, _ui?: boolean, value?: string) => {
      const input = document.activeElement as HTMLInputElement | null;
      if (fieldsMode === "frozen" || !input || !inputs.includes(input)) return false;
      const from = input.selectionStart ?? input.value.length; const to = input.selectionEnd ?? input.value.length;
      if (command === "insertText") { setNative(input, input.value.slice(0, from) + (value ?? "") + input.value.slice(to)); input.setSelectionRange(from + (value ?? "").length, from + (value ?? "").length); input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value ?? "" })); return true; }
      if (command === "delete") { setNative(input, input.value.slice(0, from) + input.value.slice(to)); input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" })); return true; }
      return false;
    }) as typeof document.execCommand;
    document.querySelector("[aria-label='Time period']")!.addEventListener("click", () => { picker.style.display = ""; });
    picker.querySelector("#cancel")!.addEventListener("click", () => { picker.style.display = "none"; });
    picker.querySelector("#apply")!.addEventListener("click", () => {
      applyClicks += 1; picker.style.display = "none";
      const toIso = (text: string) => new Date(`${text} UTC`).toISOString().slice(0, 10);
      const rendered = options.afterApply ? options.afterApply(committed) : `${short(toIso(committed[0]!), false)} - ${short(toIso(committed[1]!), false)} compared to previous period`;
      const paint = (text: string) => { document.querySelector("header p")!.textContent = text; for (const card of Array.from(document.querySelectorAll("#summary-card p, #flows-card p"))) card.textContent = text; };
      if (rendered) window.setTimeout(() => {
        paint(rendered);
        // Klaviyo restoring its stored range after a re-navigation.
        if (options.revertAfterMs !== undefined) window.setTimeout(() => paint(rangeText(left)), options.revertAfterMs);
      }, 300);
    });
    return { committed: () => committed, applyClicks: () => applyClicks };
  }
  const periodSetting = (outcome: Awaited<ReturnType<typeof prepareDashboardCaptureDocument>>) => (outcome.ok ? null : outcome.diagnostics?.periodSetting) as Record<string, unknown> | null;
  const describeOutcome = (outcome: Awaited<ReturnType<typeof prepareDashboardCaptureDocument>>) => outcome.ok ? "ok" : `${outcome.code}: ${JSON.stringify(outcome.diagnostics?.periodSetting)}`;

  it("April report, Klaviyo left on September by the previous report: replaces September with April itself", async () => {
    const home = homeLeftOn(september);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: "2026-04-01", endDate: "2026-04-30" } });
    expect(home.committed()).toEqual(["Apr 01, 2026", "Apr 30, 2026"]);
    expect(home.applyClicks()).toBe(1);
    expect(document.querySelector("header p")!.textContent).toBe("Apr 1, 2026 - Apr 30, 2026 compared to previous period");
  });

  it("records the reconciliation: expected period, rendered before/after, values entered, strategy, Apply, source page", async () => {
    homeLeftOn(september, { afterApply: () => rangeText({ startDate: "2026-04-01", endDate: "2026-04-29" }) });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(outcome.ok).toBe(false);
    expect(periodSetting(outcome)).toMatchObject({
      expectedPeriod: { startDate: "2026-04-01", endDate: "2026-04-30" }, renderedPeriodBefore: expect.stringContaining("Sep 1, 2026 - Sep 30, 2026"),
      pickerValuesEntered: ["Apr 01, 2026", "Apr 30, 2026"], entry: expect.objectContaining({ ok: true, strategy: "insert-text" }), applyClicked: true,
      renderedPeriodAfter: expect.stringContaining("Apr 1, 2026 - Apr 29, 2026"), sourcePage: "/dashboard",
    });
 }, 60_000);

  it.each([
    ["September report, Klaviyo left on April", monthPeriod("2026-04-01", "2026-04-30", "", ""), september, ["Sep 01, 2026", "Sep 30, 2026"]],
    ["October report, Klaviyo left on April (start after the shown end: end is entered first)", monthPeriod("2026-04-01", "2026-04-30", "", ""), monthPeriod("2026-10-01", "2026-10-31", "2026-09-01", "2026-09-30"), ["Oct 01, 2026", "Oct 31, 2026"]],
    ["January 2026 report, Klaviyo left on October 2026", monthPeriod("2026-10-01", "2026-10-31", "", ""), monthPeriod("2026-01-01", "2026-01-31", "2025-12-01", "2025-12-31"), ["Jan 01, 2026", "Jan 31, 2026"]],
    ["December 2025 report, Klaviyo left on January 2026 (year boundary)", monthPeriod("2026-01-01", "2026-01-31", "", ""), monthPeriod("2025-12-01", "2025-12-31", "2025-11-01", "2025-11-30"), ["Dec 01, 2025", "Dec 31, 2025"]],
    ["February 2026 report", september, monthPeriod("2026-02-01", "2026-02-28", "2026-01-01", "2026-01-31"), ["Feb 01, 2026", "Feb 28, 2026"]],
    ["leap-year February 2028 report", september, monthPeriod("2028-02-01", "2028-02-29", "2028-01-01", "2028-01-31"), ["Feb 01, 2028", "Feb 29, 2028"]],
  ])("%s", async (_case, left, report, committed) => {
    const home = homeLeftOn(left);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, report);
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: report.startDate, endDate: report.endDate } });
    expect(home.committed()).toEqual(committed);
  });

  it("a page already on the report month is used as it is: the picker is never opened", async () => {
    const home = homeLeftOn(april);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: "2026-04-01", endDate: "2026-04-30" } });
    expect(home.applyClicks()).toBe(0);
  });

  it("fields that accept programmatic writes keep working (first strategy)", async () => {
    homeLeftOn(september, { fields: "plain", afterApply: () => null });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    // Klaviyo never re-renders here, so it fails after Apply; the entry itself took on the first strategy.
    expect(periodSetting(outcome)).toMatchObject({ entry: expect.objectContaining({ ok: true, strategy: "set-value" }), applyClicked: true });
  }, 60_000);

  it("never clicks Apply when Klaviyo's fields refuse the report dates, and produces no capture target", async () => {
    const home = homeLeftOn(september, { fields: "frozen" });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", message: expect.stringContaining("Apply was not clicked") });
    expect(home.applyClicks()).toBe(0);
    expect("targetRect" in outcome).toBe(false);
    expect(periodSetting(outcome)).toMatchObject({ entry: expect.objectContaining({ ok: false, attempts: expect.arrayContaining([expect.objectContaining({ strategy: "set-value", matched: false })]) }), valuesAfterSet: ["Sep 01, 2026", "Sep 30, 2026"], pickerDismissed: true });
  }, 15_000);

  it("fails closed when Apply succeeds but Klaviyo renders another range", async () => {
    homeLeftOn(september, { afterApply: () => rangeText(september) });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
    expect("targetRect" in outcome).toBe(false);
  }, 60_000);

  it("fails closed when Klaviyo restores its stored range after Apply, and the next fresh attempt reconciles again", async () => {
    homeLeftOn(september, { revertAfterMs: 0 });
    const first = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(first.ok).toBe(false);
    expect("targetRect" in first).toBe(false);
    // A retry reloads the page (fresh source) and establishes the period again from the report.
    const home = homeLeftOn(september);
    const second = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
    expect(describeOutcome(second)).toBe("ok");
    expect(home.committed()).toEqual(["Apr 01, 2026", "Apr 30, 2026"]);
  }, 60_000);

  it("fails closed, without Apply, when the shared period helper was not loaded into the page", async () => {
    const holder = globalThis as unknown as { __tentionPeriodEntry?: unknown }; const helper = holder.__tentionPeriodEntry;
    delete holder.__tentionPeriodEntry;
    try {
      const home = homeLeftOn(september);
      const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, april);
      expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", message: expect.stringContaining("shared period helper was not loaded") });
      expect(home.applyClicks()).toBe(0);
    } finally { holder.__tentionPeriodEntry = helper; }
  });
});

/**
 * Live run dfedae86 (Club Furniture April 2026, Klaviyo left on September): the Time period dialog shows ONE combined
 * range control "Sep 01, 2026 — Sep 30, 2026" whose values belong to the component. Direct writes were re-rendered back
 * and text insertion emptied it; only its calendar changes the range. Every case starts from the range an earlier
 * report left and must end on the report's own month through the calendar — or fail closed without Apply or capture.
 */
describe("Klaviyo combined date-range control: the calendar sets any report month", () => {
  const month = (startDate: string, endDate: string) => ({ startDate, endDate, previousStartDate: "", previousEndDate: "" });
  const label = (iso: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));
  const pageRange = (range: { startDate: string; endDate: string }) => `${label(range.startDate)} - ${label(range.endDate)} compared to previous period`;

  function homeWithRangeControl(left: { startDate: string; endDate: string }, options: RangeCalendarOptions & { afterApply?: "render" | "reset" } = {}) {
    dashboard(pageRange(left));
    let applyClicks = 0;
    const dialog = document.createElement("div"); dialog.setAttribute("role", "dialog"); dialog.style.display = "none";
    dialog.innerHTML = `<label>Time period</label><button aria-haspopup="listbox">Custom</button>
      <span>Date range</span><div class="DateRangePickerInput"><input type="text" placeholder="Start Date" /><span aria-hidden="true">—</span><input type="text" placeholder="End Date" /></div>
      <label>Comparison period</label><button aria-haspopup="listbox">Previous period</button>
      <button id="apply">Apply</button><button id="cancel">Cancel</button>`;
    document.querySelector("header")!.append(dialog);
    const [start, end] = Array.from(dialog.querySelectorAll<HTMLInputElement>("input"));
    const calendar = installRangeCalendar(start!, end!, left, options);
    document.querySelector("[aria-label='Time period']")!.addEventListener("click", () => { dialog.style.display = ""; });
    dialog.querySelector("#cancel")!.addEventListener("click", () => { dialog.style.display = "none"; calendar.close(); });
    dialog.querySelector("#apply")!.addEventListener("click", () => {
      applyClicks += 1; dialog.style.display = "none"; calendar.close();
      const [from, to] = calendar.range();
      const shown = options.afterApply === "reset" || !from || !to ? pageRange(left) : pageRange({ startDate: from, endDate: to });
      window.setTimeout(() => { for (const node of Array.from(document.querySelectorAll("header p, #summary-card p, #flows-card p"))) node.textContent = shown; }, 300);
    });
    return { calendar, applyClicks: () => applyClicks };
  }
  const run = (outcome: Awaited<ReturnType<typeof prepareDashboardCaptureDocument>>) => outcome.ok ? "ok" : `${outcome.code}: ${JSON.stringify(outcome.diagnostics?.periodSetting)}`.slice(0, 3000);
  const setting = (outcome: Awaited<ReturnType<typeof prepareDashboardCaptureDocument>>) => (outcome.ok ? null : outcome.diagnostics?.periodSetting) as Record<string, unknown> | null;

  it.each([
    ["September → April 2026", month("2026-09-01", "2026-09-30"), month("2026-04-01", "2026-04-30"), 5, "previous"],
    ["November → April 2026", month("2026-11-01", "2026-11-30"), month("2026-04-01", "2026-04-30"), 7, "previous"],
    ["April → September 2026", month("2026-04-01", "2026-04-30"), month("2026-09-01", "2026-09-30"), 4, "next"],
    ["October 2026 → January 2027", month("2026-10-01", "2026-10-31"), month("2027-01-01", "2027-01-31"), 2, "next"],
    ["January 2026 → December 2025", month("2026-01-01", "2026-01-31"), month("2025-12-01", "2025-12-31"), 1, "previous"],
    ["September → February 2026", month("2026-09-01", "2026-09-30"), month("2026-02-01", "2026-02-28"), 7, "previous"],
    ["September 2026 → leap-year February 2028", month("2026-09-01", "2026-09-30"), month("2028-02-01", "2028-02-29"), 16, "next"],
  ] as const)("%s through the calendar, stepping exactly as many months as needed", async (_case, left, report, steps, direction) => {
    const home = homeWithRangeControl(left);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, report);
    expect(run(outcome)).toBe("ok");
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: report.startDate, endDate: report.endDate } });
    expect(home.calendar.range()).toEqual([report.startDate, report.endDate]);
    expect(home.calendar.clicked()).toEqual([`start:${report.startDate}`, `end:${report.endDate}`]);
    expect(home.calendar.navigations()).toBe(steps);
    expect(home.applyClicks()).toBe(1);
    expect(direction).toMatch(/previous|next/);
  }, 60_000);

  it("records the real picker structure and the calendar interaction for diagnosis", async () => {
    homeWithRangeControl(month("2026-09-01", "2026-09-30"), { afterApply: "reset" });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, month("2026-04-01", "2026-04-30"));
    expect(outcome.ok).toBe(false);
    const diagnostics = setting(outcome)!;
    expect(diagnostics).toMatchObject({ expectedPeriod: { startDate: "2026-04-01", endDate: "2026-04-30" }, renderedPeriodBefore: expect.stringContaining("Sep 1, 2026 - Sep 30, 2026"), applyClicked: true, renderedPeriodAfter: expect.stringContaining("Sep 1, 2026 - Sep 30, 2026"), sourcePage: "/dashboard" });
    expect(diagnostics.entry).toMatchObject({ ok: true, strategy: "calendar",
      calendar: { openedBy: "start-field", calendarMonthBefore: ["September 2026", "October 2026"], navigation: Array(5).fill("previous"), datesClicked: [expect.objectContaining({ iso: "2026-04-01", via: "aria-label" }), expect.objectContaining({ iso: "2026-04-30", via: "aria-label" })], rangeAfterSelection: ["Apr 01, 2026", "Apr 30, 2026"] },
      pickerStructure: { beforeOpen: expect.objectContaining({ combinedControl: expect.objectContaining({ className: "DateRangePickerInput" }), fields: [expect.objectContaining({ placeholder: "Start Date", value: "Sep 01, 2026" }), expect.objectContaining({ placeholder: "End Date", value: "Sep 30, 2026" })] }),
        afterOpen: expect.objectContaining({ monthHeadings: ["September 2026", "October 2026"], navButtons: { previous: expect.stringContaining("previous month"), next: expect.stringContaining("next month") } }) } });
  }, 60_000);

  it("a page already on the report month is used as it is: no picker, no calendar, no Apply", async () => {
    const home = homeWithRangeControl(month("2026-04-01", "2026-04-30"));
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, month("2026-04-01", "2026-04-30"));
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: "2026-04-01", endDate: "2026-04-30" } });
    expect(home.calendar.clicked()).toEqual([]); expect(home.applyClicks()).toBe(0);
  });

  it.each([
    ["adjacent-month cells labelled with their own dates", { outsideDays: "labelled" as const }],
    ["number-only day cells with number-only adjacent-month cells", { outsideDays: "number-only" as const, numberOnlyDays: true }],
  ])("never clicks an adjacent-month cell: %s", async (_case, options) => {
    // April 2026 starts on a Wednesday and ends on a Thursday: March 29–31 and May 1–2 sit in April's own grid.
    const home = homeWithRangeControl(month("2026-09-01", "2026-09-30"), options);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, month("2026-04-01", "2026-04-30"));
    expect(run(outcome)).toBe("ok");
    expect(home.calendar.clicked()).toEqual(["start:2026-04-01", "end:2026-04-30"]);
    expect(home.calendar.clicked().some((entry) => entry.endsWith(":outside"))).toBe(false);
  }, 60_000);

  it("reads a month heading painted in pieces and a one-month calendar", async () => {
    const home = homeWithRangeControl(month("2026-09-01", "2026-09-30"), { splitCaption: true, monthsShown: 1 });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, month("2026-04-01", "2026-04-30"));
    expect(run(outcome)).toBe("ok");
    expect(home.calendar.clicked()).toEqual(["start:2026-04-01", "end:2026-04-30"]);
    expect(home.calendar.navigations()).toBe(5);
  }, 60_000);

  it("fails closed when the picker selection succeeds but Apply leaves Klaviyo on the old month; no capture target", async () => {
    const home = homeWithRangeControl(month("2026-09-01", "2026-09-30"), { afterApply: "reset" });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, month("2026-04-01", "2026-04-30"));
    expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
    expect("targetRect" in outcome).toBe(false);
    expect(home.calendar.range()).toEqual(["2026-04-01", "2026-04-30"]);
  }, 60_000);

  it("never clicks Apply while the range control still shows the old month, and captures nothing", async () => {
    // A calendar with no month navigation cannot reach April from September; every other entry is rendered back.
    const home = homeWithRangeControl(month("2026-09-01", "2026-09-30"));
    const removeNavigation = new MutationObserver(() => document.querySelectorAll(".DayPickerNavigation").forEach((node) => node.remove()));
    removeNavigation.observe(document.body, { childList: true, subtree: true });
    try {
      const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, month("2026-04-01", "2026-04-30"));
      expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", message: expect.stringContaining("Apply was not clicked") });
      expect(home.applyClicks()).toBe(0);
      expect("targetRect" in outcome).toBe(false);
      expect((setting(outcome)!.entry as { calendar: { failure: string } }).calendar.failure).toMatch(/No previous-month button/);
      expect(setting(outcome)!.valuesAfterSet).toEqual(["Sep 01, 2026", "Sep 30, 2026"]);
    } finally { removeNavigation.disconnect(); }
  }, 60_000);
});

/**
 * Report cover values: Klaviyo Home → Business performance summary DOM text, exactly as rendered live (run c3d31628,
 * Sep 1–30, 2026), read only after the card itself proved the report month. Never OCR.
 */
describe("Business performance summary values for the report cover", () => {
  const sep = { startDate: "2026-09-01", endDate: "2026-09-30", previousStartDate: "2026-08-01", previousEndDate: "2026-08-31" };
  const row = (label: string, value: string, share: string) => `<div><div><div><span></span></div><p><strong>${label}</strong></p></div><div><p>${value}</p></div><p>${share}</p></div>`;
  function liveSummary(range: string, rows: { campaigns?: string | null; flows?: string | null; email?: string | null; sms?: string | null } = {}) {
    const value = (key: keyof typeof rows, fallback: string) => rows[key] === undefined ? fallback : rows[key];
    dashboard(`${range} compared to previous period`);
    document.getElementById("summary-card")!.innerHTML = `<div><span><span><span><h3 id="summary-heading">Business performance summary</h3></span><span>${range}</span></span></span></div>
      <div><div><div><h2>$584,032.35</h2><p>Total revenue</p><div><span><span>48%</span></span><p>vs. previous period</p></div></div>
      <div><h2>$173,849.26</h2><p>Attributed revenue (29.77% of total)</p><div><span><span>5%</span></span><p>vs. previous period</p></div></div></div>
      <div><div><h6>Attributed revenue</h6></div><div><div><div><div><span></span></div><p><strong>Per recipient</strong></p></div><div><p>$0.51</p></div></div>
      ${value("campaigns", "$56,527.51") === null ? "" : row("Campaigns", value("campaigns", "$56,527.51")!, "32.52%")}${value("flows", "$117,321.75") === null ? "" : row("Flows", value("flows", "$117,321.75")!, "67.48%")}
      ${value("email", "$156,674.44") === null ? "" : row("Email", value("email", "$156,674.44")!, "90.12%")}${value("sms", "$17,174.82") === null ? "" : row("Text message", value("sms", "$17,174.82")!, "9.88%")}
      <div><div><div><span></span></div><p><strong>Push</strong></p></div><div><p><a><span>Set up push notifications</span></a></p></div></div>
      <div><div><div><span></span></div><p><strong>WhatsApp</strong></p></div><div><p><a><span>Set up WhatsApp</span></a></p></div></div></div></div></div>`;
  }

  it("reads Total revenue, Email (not total attributed), Campaigns and Flows beside their own labels", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026");
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, sep);
    expect(outcome).toMatchObject({ ok: true, businessPerformanceIssues: [], businessPerformance: {
      totalRevenue: "$584,032.35", totalAttributedRevenue: "$173,849.26", emailAttributedRevenue: "$156,674.44", smsAttributedRevenue: "$17,174.82",
      campaignRevenue: "$56,527.51", flowRevenue: "$117,321.75", visiblePeriodText: "Sep 1, 2026 - Sep 30, 2026" } });
  });

  it("reads the Attributed revenue total even when Klaviyo splits its label across elements, and records what it read", async () => {
    liveSummary("Oct 1, 2026 - Oct 31, 2026");
    const label = Array.from(document.querySelectorAll("#summary-card p")).find((node) => node.textContent?.startsWith("Attributed revenue ("))!;
    label.innerHTML = "Attributed revenue <span>(20.83% of total)</span>";
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, { startDate: "2026-10-01", endDate: "2026-10-31", previousStartDate: "2026-09-01", previousEndDate: "2026-09-30" });
    expect(outcome).toMatchObject({ ok: true, businessPerformance: { totalAttributedRevenue: "$173,849.26" },
      businessPerformanceReadout: { totalAttributedRevenue: { labels: expect.arrayContaining(["Attributed revenue (20.83% of total)"]), values: ["$173,849.26"] }, flowRevenue: { labels: ["Flows"], values: ["$117,321.75"] } } });
  });

  it("reads Klaviyo's printed Campaigns / Flows share beside each row, never the vs-previous-period deltas", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026");
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, sep);
    expect(outcome).toMatchObject({ ok: true, businessPerformance: { campaignRevenueShare: "32.52%", flowRevenueShare: "67.48%" } });
  });

  it("a missing or ambiguous share is null and never fails the card (monthly does not use it)", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026");
    const shares = Array.from(document.querySelectorAll("#summary-card p")).filter((node) => /^\d+\.\d+%$/.test(node.textContent ?? ""));
    shares.find((node) => node.textContent === "32.52%")!.remove();
    shares.find((node) => node.textContent === "67.48%")!.insertAdjacentHTML("afterend", "<p>12.00%</p>");
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, sep);
    expect(outcome).toMatchObject({ ok: true, businessPerformanceIssues: [], businessPerformance: { campaignRevenue: "$56,527.51", campaignRevenueShare: null, flowRevenueShare: null } });
  });

  it("names the missing metric instead of inventing a value", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026", { flows: null });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, sep);
    expect(outcome).toMatchObject({ ok: true, businessPerformance: null, businessPerformanceIssues: [expect.stringContaining("Revenue from Flows")] });
  });

  it("keeps a missing Text message channel as absent, not zero", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026", { sms: null });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, sep);
    expect(outcome).toMatchObject({ ok: true, businessPerformance: { smsAttributedRevenue: null, emailAttributedRevenue: "$156,674.44" } });
  });

  it("reads nothing while the card shows another period", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    try {
      liveSummary("Sep 1, 2026 - Sep 30, 2026");
      const result = prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, { startDate: "2026-04-01", endDate: "2026-04-30", previousStartDate: "2026-03-01", previousEndDate: "2026-03-31" });
      await vi.advanceTimersByTimeAsync(60_000);
      const outcome = await result;
      expect(outcome.ok).toBe(false);
      expect("businessPerformance" in outcome).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("reads no cover values for Top 5 Flows", async () => {
    liveSummary("Sep 1, 2026 - Sep 30, 2026");
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, sep);
    expect(outcome.ok && "businessPerformance" in outcome).toBe(false);
  });
});

/**
 * Cross-client period reconciliation (run c80dcbab, Steven Dann October 2026). The adapter receives no client identity:
 * only the state Klaviyo Home was left in differs between accounts, so every case below is a page state, and the same
 * report month must come out of each one.
 */
describe("report period from any Klaviyo Home state, for any client", () => {
  const october = { startDate: "2026-10-01", endDate: "2026-10-31", previousStartDate: "2026-09-01", previousEndDate: "2026-09-30" };
  const shown = (padded: string) => padded.replace(/ 0(\d),/, " $1,");
  interface HomeState { timePeriod: "Last 30 days" | "Custom"; timeFields: [string, string]; comparison: "Previous period" | "Custom"; comparisonFields: [string, string]; rendered: string; restoreOnApply?: "first" | "always" }
  /** Klaviyo Home's live Time period dialog: Time period picker + its range, then Comparison period picker + its range. */
  function klaviyoHome(state: HomeState) {
    dashboard(state.rendered);
    let opened = 0; let applies = 0;
    const picker = document.createElement("div"); picker.setAttribute("role", "dialog"); picker.style.display = "none";
    picker.innerHTML = `<label>Time period</label><button id="tp" aria-haspopup="listbox">${state.timePeriod}</button>
      <div id="range"${state.timePeriod === "Custom" ? "" : ` style="display:none"`}><span>Date range</span><input placeholder="Start Date" value="${state.timeFields[0]}" /><input placeholder="End Date" value="${state.timeFields[1]}" /></div>
      <label>Comparison period</label><button id="cp" aria-haspopup="listbox">${state.comparison}</button>
      <div id="cmp-range"${state.comparison === "Custom" ? "" : ` style="display:none"`}><span>Date range</span><input placeholder="Start Date" value="${state.comparisonFields[0]}" /><input placeholder="End Date" value="${state.comparisonFields[1]}" /></div>
      <button id="apply">Apply</button><button id="cancel">Cancel</button>`;
    document.querySelector("header")!.append(picker);
    const field = (selector: string) => Array.from(picker.querySelectorAll<HTMLInputElement>(`${selector} input`)).map((input) => input.value);
    const close = () => { picker.style.display = "none"; document.getElementById("tp-options")?.remove(); };
    document.querySelector("[aria-label='Time period']")!.addEventListener("click", () => { opened += 1; picker.style.display = ""; });
    picker.querySelector("#tp")!.addEventListener("click", () => {
      const list = document.createElement("ul"); list.id = "tp-options"; list.setAttribute("role", "listbox");
      list.innerHTML = `<li role="option">Last 30 days</li><li role="option">Custom</li>`;
      list.lastElementChild!.addEventListener("click", () => { picker.querySelector("#tp")!.textContent = "Custom"; (picker.querySelector("#range") as HTMLElement).style.display = ""; list.remove(); });
      document.body.append(list);
    });
    picker.querySelector("#cancel")!.addEventListener("click", close);
    picker.querySelector("#apply")!.addEventListener("click", () => {
      applies += 1; close();
      const custom = picker.querySelector("#tp")!.textContent === "Custom";
      const [start, end] = field("#range"); const [cmpStart, cmpEnd] = field("#cmp-range");
      const comparison = picker.querySelector("#cp")!.textContent === "Custom" ? `${shown(cmpStart!)} - ${shown(cmpEnd!)}` : "previous period";
      // Klaviyo restoring its stored rolling range after Apply.
      const restore = state.restoreOnApply === "always" || (state.restoreOnApply === "first" && applies === 1);
      if (restore) { picker.querySelector("#tp")!.textContent = "Last 30 days"; (picker.querySelector("#range") as HTMLElement).style.display = "none"; }
      const text = custom && !restore ? `${shown(start!)} - ${shown(end!)} compared to ${comparison}` : state.rendered;
      window.setTimeout(() => { document.querySelector("header p")!.textContent = text; for (const card of Array.from(document.querySelectorAll("#summary-card p, #flows-card p"))) card.textContent = text; }, 300);
    });
    return { opened: () => opened, applies: () => applies, timeFields: () => field("#range"), comparisonFields: () => field("#cmp-range"), timePeriod: () => picker.querySelector("#tp")!.textContent };
  }
  const outcomeText = (outcome: Awaited<ReturnType<typeof prepareDashboardCaptureDocument>>) => outcome.ok ? "ok" : `${outcome.code}: ${JSON.stringify(outcome.diagnostics?.periodSetting)}`;
  /** Club Furniture's state before its passing October run: Time period already Custom on October. */
  const alreadyOnOctober: HomeState = { timePeriod: "Custom", timeFields: ["Oct 01, 2026", "Oct 31, 2026"], comparison: "Previous period", comparisonFields: ["", ""], rendered: "Oct 1, 2026 - Oct 31, 2026 compared to previous period" };
  /** Steven Dann's live state in run c80dcbab: Time period "Last 30 days", Comparison period Custom on Oct 1–31. */
  const stevenDannLive: HomeState = { timePeriod: "Last 30 days", timeFields: ["Jul 02, 2026", "Aug 01, 2026"], comparison: "Custom", comparisonFields: ["Oct 01, 2026", "Oct 31, 2026"], rendered: "Oct 7, 2026 - Nov 6, 2026 compared to Oct 1, 2026 - Oct 31, 2026" };

  it("already on the report month (Club Furniture's state): proves it and never opens the picker", async () => {
    const home = klaviyoHome(alreadyOnOctober);
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october))).toBe("ok");
    expect(home.opened()).toBe(0);
  });

  it("Last 30 days with a Custom comparison (Steven Dann, run c80dcbab): switches Time period to Custom and sets Oct 1–31, never touching the comparison fields", async () => {
    const home = klaviyoHome(stevenDannLive);
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october);
    expect(outcomeText(outcome)).toBe("ok");
    expect(outcome).toMatchObject({ ok: true, observedPeriod: { startDate: "2026-10-01", endDate: "2026-10-31" } });
    expect(home.timePeriod()).toBe("Custom");
    // Right on the first Apply: the Time period itself was set, not the comparison's fields.
    expect(home.applies()).toBe(1);
    expect(home.timeFields()).toEqual(["Oct 01, 2026", "Oct 31, 2026"]);
    expect(home.comparisonFields()).toEqual(["Oct 01, 2026", "Oct 31, 2026"]);
    expect(document.querySelector("#summary-card p")!.textContent).toBe("Oct 1, 2026 - Oct 31, 2026 compared to Oct 1, 2026 - Oct 31, 2026");
  }, 30_000);

  it("never takes the comparison half for the report month, even before the selected range is painted", async () => {
    const home = klaviyoHome({ ...stevenDannLive, rendered: "Time period compared to Oct 1, 2026 - Oct 31, 2026" });
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october))).toBe("ok");
    expect(home.opened()).toBeGreaterThan(0);
    expect(home.timeFields()).toEqual(["Oct 01, 2026", "Oct 31, 2026"]);
  }, 30_000);

  it("another calendar month left Custom (September) → October", async () => {
    const home = klaviyoHome({ timePeriod: "Custom", timeFields: ["Sep 01, 2026", "Sep 30, 2026"], comparison: "Previous period", comparisonFields: ["", ""], rendered: "Sep 1, 2026 - Sep 30, 2026 compared to previous period" });
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october))).toBe("ok");
    expect(home.timeFields()).toEqual(["Oct 01, 2026", "Oct 31, 2026"]);
  }, 30_000);

  it("Apply restores Last 30 days once: the second round re-selects Custom, enters the month again and confirms it", async () => {
    const home = klaviyoHome({ ...stevenDannLive, restoreOnApply: "first" });
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october))).toBe("ok");
    expect(home.applies()).toBe(2);
    expect(document.querySelector("header p")!.textContent).toBe("Oct 1, 2026 - Oct 31, 2026 compared to Oct 1, 2026 - Oct 31, 2026");
  }, 60_000);

  it("a period Klaviyo will not change is never captured, and both rounds are reported", async () => {
    klaviyoHome({ ...stevenDannLive, restoreOnApply: "always" });
    const outcome = await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october);
    expect(outcome).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED" });
    expect(outcome.ok ? null : outcome.diagnostics?.periodSetting).toMatchObject({ rounds: [
      expect.objectContaining({ round: 1, pickerMode: "Last 30 days", applyClicked: true, retryReason: expect.any(String), renderedPeriodAfter: expect.stringContaining("Oct 7, 2026 - Nov 6, 2026") }),
      expect.objectContaining({ round: 2, applyClicked: true }),
    ] });
  }, 60_000);

  it("the same report month comes out whichever client's state comes first: Club Furniture's, then Steven Dann's, on one tab", async () => {
    klaviyoHome(alreadyOnOctober);
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_OVERVIEW, october))).toBe("ok");
    const steven = klaviyoHome(stevenDannLive);
    expect(outcomeText(await prepareDashboardCaptureDocument(PLACED_ORDER_TOP_FLOWS, october))).toBe("ok");
    expect(steven.timeFields()).toEqual(["Oct 01, 2026", "Oct 31, 2026"]);
  }, 60_000);
});

/**
 * Every Klaviyo Home section follows Home's page-level Conversion metric selector, not only Top Flows. Live, Adept
 * Engraving (Client Setup: Placed Order, verified): the weekly Current/Previous Week overviews passed while Home showed
 * Checkout Success. One shared normalization (the same code path as Top Flows) now sets Home to Client Setup's metric,
 * waits for the summary card to re-render under it, re-verifies the exact period, and only then measures.
 */
describe("Klaviyo Home Conversion metric normalization for the Business performance summary (all Home sections)", () => {
  const METRICS = ["Placed Order Value", "Checkout Success", "Placed Order", "Ordered Product"];
  const weeklyCurrent = { startDate: "2026-12-11", endDate: "2026-12-17", previousStartDate: "2026-12-04", previousEndDate: "2026-12-10" };
  // Weekly "Overview - Previous Week" is the overview adapter run on the shifted (previous) week.
  const weeklyPrevious = { startDate: "2026-12-04", endDate: "2026-12-10", previousStartDate: "2026-11-27", previousEndDate: "2026-12-03" };
  const RANGES = { monthly: "Jul 1, 2026 – Jul 31, 2026 compared to previous period", current: "Dec 11, 2026 – Dec 17, 2026 compared to previous period", previous: "Dec 4, 2026 – Dec 10, 2026 compared to previous period" };
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  /** A Klaviyo-like selector: a portal listbox; choosing re-renders the summary card unless `rerender` is "never". */
  function homeSelector(home: string, rerender: "replace" | "inner" | "never" = "replace") {
    const state = { selections: [] as string[], opens: 0 };
    const control = document.querySelector("header button[aria-haspopup=listbox]")!;
    control.id = "metric-control"; control.innerHTML = `<span>${home}</span>`;
    const listener = (event: Event) => {
      const target = event.target as Element;
      if (target.closest?.("#metric-control")) {
        if (!document.getElementById("metric-listbox")) { state.opens += 1; document.body.insertAdjacentHTML("beforeend", `<div id="metric-listbox" role="listbox">${METRICS.map((metric) => `<div role="option"><span>${metric}</span></div>`).join("")}</div>`); }
        return;
      }
      const option = target.closest?.("#metric-listbox [role=option]"); if (!option) return;
      const chosen = option.textContent!.trim(); state.selections.push(chosen);
      document.getElementById("metric-listbox")!.remove();
      document.getElementById("metric-control")!.innerHTML = `<span>${chosen}</span>`;
      if (rerender === "never") return;
      window.setTimeout(() => {
        const card = document.getElementById("summary-card")!;
        if (rerender === "replace") card.outerHTML = card.outerHTML; else card.querySelector("div")!.insertAdjacentHTML("beforeend", "<span></span>");
      }, 40);
    };
    document.addEventListener("click", listener, true);
    cleanups.push(() => document.removeEventListener("click", listener, true));
    return state;
  }
  const overview = (metric = "Placed Order") => dashboardTargetFor("overview", { conversionMetric: metric });

  it.each([
    ["Monthly Executive Summary", RANGES.monthly, period],
    ["Weekly Overview - Current Week", RANGES.current, weeklyCurrent],
    ["Weekly Overview - Previous Week", RANGES.previous, weeklyPrevious],
  ])("%s: Home on Checkout Success is switched to Placed Order, re-rendered, period re-verified, then captured", async (_name, range, expected) => {
    dashboard(range);
    const selector = homeSelector("Checkout Success");
    const result = await prepareDashboardCaptureDocument(overview(), expected, 2_000, 3_000);
    expect(result).toMatchObject({ ok: true, targetRect: { conversionMetric: "Placed Order", width: 900, height: 532 } });
    expect(selector.selections).toEqual(["Placed Order"]);
    expect(document.querySelector("#metric-control")!.textContent).toBe("Placed Order");
  });

  it("a card that re-renders in place (no node replacement) also proves the switch", async () => {
    dashboard(RANGES.current);
    homeSelector("Checkout Success", "inner");
    await expect(prepareDashboardCaptureDocument(overview(), weeklyCurrent, 2_000, 3_000)).resolves.toMatchObject({ ok: true, targetRect: { conversionMetric: "Placed Order" } });
  });

  it("Home already on Placed Order: the selector is never opened and the capture records Placed Order", async () => {
    dashboard(RANGES.current);
    const selector = homeSelector("Placed Order");
    await expect(prepareDashboardCaptureDocument(overview(), weeklyCurrent, 2_000, 3_000)).resolves.toMatchObject({ ok: true, targetRect: { conversionMetric: "Placed Order" } });
    expect(selector.opens).toBe(0); expect(selector.selections).toEqual([]);
  });

  it("the control changes but the summary card never re-renders: HOME_CONVERSION_METRIC_NOT_APPLIED (retryable), nothing captured", async () => {
    dashboard(RANGES.current);
    homeSelector("Checkout Success", "never");
    const result = await prepareDashboardCaptureDocument(overview(), weeklyCurrent, 2_000, 1_200);
    expect(result).toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_APPLIED" });
    expect(result).not.toHaveProperty("targetRect");
  });

  it("the exact metric only: Placed Order Value is never accepted for Placed Order", async () => {
    dashboard(RANGES.monthly);
    const selector = homeSelector("Placed Order Value");
    await expect(prepareDashboardCaptureDocument(overview(), period, 2_000, 3_000)).resolves.toMatchObject({ ok: true, targetRect: { conversionMetric: "Placed Order" } });
    expect(selector.selections).toEqual(["Placed Order"]);
  });

  it("Client Setup is authoritative: a client on Checkout Success is normalized to Checkout Success, never to a default", async () => {
    dashboard(RANGES.current);
    const selector = homeSelector("Placed Order");
    await expect(prepareDashboardCaptureDocument(overview("Checkout Success"), weeklyCurrent, 2_000, 3_000)).resolves.toMatchObject({ ok: true, targetRect: { conversionMetric: "Checkout Success" } });
    expect(selector.selections).toEqual(["Checkout Success"]);
  });

  it("no verified metric from Client Setup: every Home section fails closed with HOME_CONVERSION_METRIC_NOT_CONFIGURED", async () => {
    dashboard(RANGES.current);
    await expect(prepareDashboardCaptureDocument(DASHBOARD_TARGETS.overview, weeklyCurrent, 2_000, 1_200)).resolves.toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_CONFIGURED" });
    await expect(prepareDashboardCaptureDocument(DASHBOARD_TARGETS.top_flows, weeklyCurrent, 2_000, 1_200)).resolves.toMatchObject({ ok: false, code: "HOME_CONVERSION_METRIC_NOT_CONFIGURED" });
  });

  it("one shared descriptor contract: every Home target carries Client Setup's metric", () => {
    expect(dashboardTargetFor("overview", { conversionMetric: " Placed Order " }).expectedConversionMetric).toBe("Placed Order");
    expect(dashboardTargetFor("top_flows", { conversionMetric: "Placed Order" }).expectedConversionMetric).toBe("Placed Order");
    expect(dashboardTargetFor("overview", {}).expectedConversionMetric).toBeNull();
  });
});
