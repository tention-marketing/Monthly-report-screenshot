import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAMPAIGNS_ADAPTER_BUDGET_MS, prepareCampaignsCaptureDocument, TOP_CAMPAIGN_ROW_COUNT, type CampaignsAdapterResult, type CampaignsCaptureRequest } from "./campaigns-capture.js";

/**
 * Top 5 Campaigns first-run readiness: a configurable model of Klaviyo's Campaigns listing whose filters apply
 * asynchronously (saved filter states, slow pages, chips that vanish during re-render, toolbars that are replaced,
 * clicks that do not stick, months that revert). Every scenario runs the adapter ONCE, as one Start would.
 */
const request: CampaignsCaptureRequest = { clientName: "Acme Home", clientTimezone: "America/New_York", conversionMetric: "Placed Order", desiredCount: TOP_CAMPAIGN_ROW_COUNT, period: { startDate: "2026-08-01", endDate: "2026-08-31" } };
type Row = [name: string, status: string, type: string, sendDate: string, revenue: string];
const AUGUST = "Aug 1, 2026 – Aug 31, 2026";
const SAVED_MONTH = { requested: AUGUST, july: "Jul 1, 2026 – Jul 31, 2026", last30: "Last 30 days" } as const;
const augustRows: Row[] = [
  ["Labor Day Early Access", "Sent", "Email", "Aug 28, 2026 10:00 AM", "$4,210.50"],
  ["Summer Clearance", "Sent", "Email", "Aug 14, 2026 9:00 AM", "$9,800.00"],
  ["SMS Flash Sale", "Sent", "SMS", "Aug 5, 2026 6:00 PM", "$1,050.25"],
  ["Back to School", "Sent", "Email", "Aug 20, 2026 8:00 AM", "$6,400.00"],
  ["SMS Weekend", "Sent", "SMS", "Aug 23, 2026 11:00 AM", "$2,980.75"],
  ["Old blast", "Sent", "Email", "Aug 2, 2026 11:00 AM", "$300.00"],
  ["Draft idea", "Draft", "Email", "", "—"],
  ["Fall preview", "Scheduled", "Email", "Sep 3, 2026 9:00 AM", "—"],
  ["Recliner promo", "Canceled", "Email", "Aug 26, 2026 7:15 PM", "—"],
];
const julyRows: Row[] = [["July Fourth Blowout", "Sent", "Email", "Jul 4, 2026 9:00 AM", "$99,000.00"], ["July Draft", "Draft", "Email", "", "—"]];
/** The live first-run shape: late listing, wrong saved month, slow table, slow Sent re-render behind a loader, vanishing chip. */
export const SLOW_ACCOUNT = { pageDelayMs: 24_000, savedMonth: "july", monthApplyDelayMs: 12_000, tableDelayMs: 14_000, statusRenderDelayMs: 14_000, loadingMs: 14_000, chipBlankMs: 3_000, optionStateHidden: true } as const;
const TOP5 = ["Summer Clearance", "Back to School", "Labor Day Early Access", "SMS Weekend", "SMS Flash Sale"];

interface Model {
  rows?: Row[]; account?: string;
  savedStatus?: "All" | "Draft" | "Sent"; savedMonth?: keyof typeof SAVED_MONTH;
  pageDelayMs?: number; tableDelayMs?: number;
  statusRenderDelayMs?: number; loadingMs?: number; chipBlankMs?: number; replaceToolbar?: boolean;
  ignoredSentClicks?: number; optionStateHidden?: boolean; menuOpens?: boolean;
  monthApplyDelayMs?: number; ignoredMonthApplies?: number; revertMonthOnceAfterStatus?: boolean;
  staleRowsWhileLoading?: boolean; neverSettles?: boolean;
}
let listeners = new AbortController();
const rect = (left = 10, top = 20, width = 400, height = 40) => ({ x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

function klaviyo(model: Model = {}) {
  const rows = model.rows ?? augustRows;
  const state = { status: new Set<string>(model.savedStatus && model.savedStatus !== "All" ? [model.savedStatus] : []), month: SAVED_MONTH[model.savedMonth ?? "requested"], ignoredSentClicks: model.ignoredSentClicks ?? 0, ignoredMonthApplies: model.ignoredMonthApplies ?? 0, monthReverted: false, statusApplications: 0, monthApplications: 0 };
  window.history.replaceState({}, "", `/omnicampaigns?appBarNav=true&startDate=${request.period.startDate}&endDate=${request.period.endDate}`);
  document.body.innerHTML = `<header><button aria-label="Account Menu">${model.account ?? "Acme Home"}</button></header><main></main>`;
  const main = document.querySelector("main")!;
  const chipText = () => state.status.size ? `Status: ${[...state.status].join(", ")}` : "Status";
  const amount = (value: string) => Number(value.replace(/[^0-9.]/g, "")) || -1;
  const renderRows = (visibleStatuses: Set<string>) => {
    const source = state.month === AUGUST ? rows : julyRows;
    const shown = source.filter((row) => !visibleStatuses.size || visibleStatuses.has(row[1])).sort((a, b) => amount(b[4]) - amount(a[4]));
    document.querySelector("tbody")!.innerHTML = shown.map((cells) => `<tr>${cells.map((cell, index) => index === 3 ? `<td>${cell}</td><td>40%</td><td>2%</td>` : `<td>${cell}</td>`).join("")}</tr>`).join("");
  };
  const renderToolbar = () => {
    document.getElementById("toolbar")?.remove();
    main.insertAdjacentHTML("afterbegin", `<div id="toolbar"><button>Tags</button><button id="status-filter">${chipText()}</button></div>`);
    document.getElementById("status-filter")!.addEventListener("click", () => { if (model.menuOpens !== false) menu.removeAttribute("hidden"); });
  };
  const show = () => {
    main.insertAdjacentHTML("beforeend", `<h1>Campaigns</h1>
      <button id="period" aria-label="Date range">${state.month}</button>
      <div id="dialog" role="dialog" hidden><ul><li id="custom">Custom</li></ul><input aria-label="Start date" placeholder="MM/DD/YYYY" /><input aria-label="End date" placeholder="MM/DD/YYYY" /><button id="apply">Apply</button></div>
      <div id="status-menu" role="listbox" hidden>${["Draft", "Scheduled", "Sent", "Canceled"].map((status) => `<div role="option"${model.optionStateHidden ? "" : ` aria-selected="${state.status.has(status)}"`}>${status}</div>`).join("")}</div>
      <button aria-label="Conversion metric">Placed Order</button>
      <table><thead><tr><th>Campaign</th><th>Status</th><th>Type</th><th>Send date</th><th>Open rate</th><th>Click rate</th><th aria-sort="descending">Placed Order</th></tr></thead><tbody></tbody></table>`);
    renderToolbar();
    if (model.tableDelayMs === undefined) renderRows(state.status); else if (Number.isFinite(model.tableDelayMs)) window.setTimeout(() => renderRows(state.status), model.tableDelayMs);
    wire();
  };
  const menu = { removeAttribute: (_name: string) => document.getElementById("status-menu")?.removeAttribute("hidden") } as unknown as HTMLElement;
  const wire = () => {
    const dialog = document.getElementById("dialog")!;
    document.getElementById("period")!.addEventListener("click", () => dialog.removeAttribute("hidden"));
    document.getElementById("apply")!.addEventListener("click", () => {
      state.monthApplications += 1;
      if (state.ignoredMonthApplies > 0) { state.ignoredMonthApplies -= 1; dialog.setAttribute("hidden", ""); return; }
      window.setTimeout(() => { state.month = AUGUST; document.getElementById("period")!.textContent = AUGUST; dialog.setAttribute("hidden", ""); renderRows(state.status); }, model.monthApplyDelayMs ?? 1_000);
    });
    for (const option of Array.from(document.querySelectorAll("#status-menu [role=option]"))) option.addEventListener("click", () => {
      const name = option.textContent!;
      if (name === "Sent" && state.ignoredSentClicks > 0) { state.ignoredSentClicks -= 1; return; }
      const pending = pendingSelection();
      if (pending.has(name)) pending.delete(name); else pending.add(name);
      if (!model.optionStateHidden) option.setAttribute("aria-selected", String(pending.has(name)));
    });
  };
  let pending: Set<string> | null = null;
  const pendingSelection = () => (pending ??= new Set(state.status));
  document.addEventListener("keydown", (event) => {
    const element = document.getElementById("status-menu");
    if (event.key !== "Escape" || !element || element.hasAttribute("hidden")) return;
    element.setAttribute("hidden", "");
    if (!pending) return;
    state.status = pending; pending = null; state.statusApplications += 1;
    const table = document.querySelector("table")!;
    if (model.loadingMs || model.neverSettles) table.setAttribute("aria-busy", "true");
    if (model.chipBlankMs) { document.getElementById("toolbar")!.remove(); window.setTimeout(renderToolbar, model.chipBlankMs); }
    else if (model.replaceToolbar) renderToolbar();
    else document.getElementById("status-filter")!.textContent = chipText();
    if (model.neverSettles) return;
    window.setTimeout(() => {
      renderRows(state.status);
      if (model.revertMonthOnceAfterStatus && !state.monthReverted) { state.monthReverted = true; state.month = SAVED_MONTH.july; document.getElementById("period")!.textContent = state.month; }
    }, model.statusRenderDelayMs ?? 300);
    if (model.loadingMs) window.setTimeout(() => table.removeAttribute("aria-busy"), Math.max(model.loadingMs, model.statusRenderDelayMs ?? 300));
  }, { signal: listeners.signal });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return this.closest("[hidden]") ? rect(0, 0, 0, 0) : rect(); });
  if (model.pageDelayMs) window.setTimeout(show, model.pageDelayMs); else show();
  return state;
}

/** Runs the adapter once (one Start), as Chrome injects it, letting simulated time pass. Klaviyo's own timers are simulated too. */
async function runOnce(budgetMs = CAMPAIGNS_ADAPTER_BUDGET_MS + 20_000): Promise<CampaignsAdapterResult> {
  try {
    const injected = new Function("request", `return (${prepareCampaignsCaptureDocument.toString()})(request);`) as typeof prepareCampaignsCaptureDocument;
    const result = injected(request);
    await vi.advanceTimersByTimeAsync(budgetMs);
    return await result;
  } finally { vi.useRealTimers(); }
}
const describeOutcome = (outcome: CampaignsAdapterResult) => outcome.ok ? "ok" : `${outcome.code}: ${outcome.message} ${JSON.stringify((outcome.diagnostics as { topCampaigns?: unknown })?.topCampaigns)}`;
const readiness = (outcome: CampaignsAdapterResult) => (outcome.ok ? (outcome.targetRect.ranking as { readiness: Record<string, unknown> }).readiness : (outcome.diagnostics as { topCampaigns: Record<string, unknown> }).topCampaigns);
function expectTop5(outcome: CampaignsAdapterResult) {
  expect(describeOutcome(outcome)).toBe("ok");
  if (!outcome.ok) return;
  expect(outcome.evidence.rows.map((row) => row.name)).toEqual(TOP5);
  expect(outcome.evidence.rows.every((row) => row.status === "Sent")).toBe(true);
  expect(outcome.observedPeriod).toEqual(request.period);
  expect(Array.from(document.querySelectorAll("tbody tr")).every((row) => row.children[1]!.textContent === "Sent")).toBe(true);
  expect(document.getElementById("period")).toHaveTextContent(AUGUST);
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] }); });
afterEach(() => { vi.useRealTimers(); listeners.abort(); listeners = new AbortController(); vi.restoreAllMocks(); document.body.innerHTML = ""; window.history.replaceState({}, "", "/"); });

describe("Top 5 Campaigns: Status = Sent readiness handshake (one Start, every account state)", () => {
  it("1. Status Sent applies immediately", async () => {
    klaviyo();
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 1, observedStatus: "Status: Sent", observedMonth: AUGUST, finalFailureReason: null });
  });

  it("2 + 5. Sent applies after a delayed, slow table re-render (loader visible meanwhile)", async () => {
    klaviyo({ statusRenderDelayMs: 12_000, loadingMs: 12_000 });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 1 });
    expect(readiness(outcome).settleDurationMs).toBeGreaterThanOrEqual(12_000);
  });

  it("3. the Sent chip disappears during the re-render and comes back: waited out, one attempt, PASS", async () => {
    klaviyo({ chipBlankMs: 4_000, optionStateHidden: true });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 1, observedStatus: "Status: Sent" });
    if (outcome.ok) expect((outcome.targetRect.ranking as { sort: { statusFilter: { uiStateProof: string } } }).sort.statusFilter.uiStateProof).toBe("status-chip-names-sent");
  });

  it("4. the toolbar DOM is replaced after the selection: the new chip is re-queried, never the stale one", async () => {
    klaviyo({ replaceToolbar: true, optionStateHidden: true });
    expectTop5(await runOnce());
  });

  it("6. the first Sent click does not stick: the settled wrong state is detected and Sent re-applied once", async () => {
    const page = klaviyo({ ignoredSentClicks: 1 });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 2 });
    expect(page.statusApplications).toBe(1);
  });

  it("7. saved Status = All", async () => { klaviyo({ savedStatus: "All" }); expectTop5(await runOnce()); });

  it("8. saved Status = Draft: Draft is deselected and only Sent selected", async () => {
    const page = klaviyo({ savedStatus: "Draft" });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect([...page.status]).toEqual(["Sent"]);
  });

  it("9. saved Status already Sent: proven from the page, no filter change", async () => {
    const page = klaviyo({ savedStatus: "Sent" });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 0 });
    expect(page.statusApplications).toBe(0);
  });

  it("10. saved month is wrong (July): the exact month is applied before anything is ranked", async () => {
    const page = klaviyo({ savedMonth: "july" });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(page.monthApplications).toBe(1);
    expect(outcome.ok && outcome.evidence.rows.some((row) => row.name === "July Fourth Blowout")).toBe(false);
  });

  it("11. the exact month applies slowly (\"Last 30 days\" saved)", async () => {
    klaviyo({ savedMonth: "last30", monthApplyDelayMs: 9_000 });
    expectTop5(await runOnce());
  });

  it("12. month and Status both need re-application, and the month reverts once after Sent is applied", async () => {
    const page = klaviyo({ savedMonth: "july", ignoredMonthApplies: 1, ignoredSentClicks: 1, revertMonthOnceAfterStatus: true });
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(page.monthApplications).toBe(3);
    expect(readiness(outcome)).toMatchObject({ monthApplyAttempts: 3 });
    expect(readiness(outcome).filterApplyAttempts).toBeGreaterThanOrEqual(2);
  });

  it("13 + 14. many campaigns, mixed Email + SMS: the true Top 5 Sent, with their channels", async () => {
    const many: Row[] = Array.from({ length: 140 }, (_, index) => [`Campaign ${index}`, ["Sent", "Draft", "Scheduled", "Canceled"][index % 4]!, index % 3 ? "Email" : "SMS", `Aug ${1 + (index % 28)}, 2026 9:00 AM`, index % 4 === 0 ? `$${(index * 37.5).toFixed(2)}` : "—"]);
    klaviyo({ rows: many, statusRenderDelayMs: 5_000, loadingMs: 5_000 });
    const outcome = await runOnce();
    expect(describeOutcome(outcome)).toBe("ok");
    if (!outcome.ok) return;
    expect(outcome.evidence.rows.map((row) => [row.name, row.type])).toEqual([["Campaign 136", "Email"], ["Campaign 132", "SMS"], ["Campaign 128", "Email"], ["Campaign 124", "Email"], ["Campaign 120", "SMS"]]);
    expect(outcome.evidence.eligibleRowCount).toBe(35);
  });

  it("15. zero qualifying campaigns: typed NO_DATA once Sent is shown and the table stays empty", async () => {
    klaviyo({ rows: augustRows.filter((row) => row[1] !== "Sent") });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_NO_DATA", diagnostics: { topCampaigns: { finalFailureReason: "NO_SENT_CAMPAIGNS", observedStatus: "Status: Sent" } } });
  });

  it("16 + 20. a slow account (page, month, table and filter all slow) passes on ONE Start — no second Start", async () => {
    // The live shape: the listing renders late, the saved month is wrong, the table loads slowly, Sent re-renders
    // slowly behind a loader with stale rows and a vanishing chip. The old single 55 s budget left the Status check
    // no time here; each stage now has its own bounded budget.
    const page = klaviyo(SLOW_ACCOUNT);
    const outcome = await runOnce();
    expectTop5(outcome);
    expect(page.statusApplications).toBe(1);
    // Longer than the old single 55 s budget for the whole adapter — yet one bounded run, no second Start.
    expect(readiness(outcome).attemptDurationMs).toBeGreaterThan(55_000);
    expect(readiness(outcome).attemptDurationMs).toBeLessThan(CAMPAIGNS_ADAPTER_BUDGET_MS);
  });

  it("17. a wrong account still fails at once, before any filter is touched", async () => {
    const page = klaviyo({ account: "Other Brand" });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "CAMPAIGNS_ACCOUNT_UNPROVEN" });
    expect(readiness(outcome).attemptDurationMs).toBeLessThanOrEqual(11_000);
    expect(page.statusApplications + page.monthApplications).toBe(0);
  });

  it("18. Sent that genuinely cannot be applied still fails, with the exact reason, after bounded re-application", async () => {
    klaviyo({ ignoredSentClicks: Number.POSITIVE_INFINITY });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { finalFailureReason: "CLICK_NOT_REGISTERED", filterApplyAttempts: 3, observedStatus: "Status" } } });
    expect(readiness(outcome).attemptDurationMs).toBeLessThan(CAMPAIGNS_ADAPTER_BUDGET_MS);
  });

  it("19. a page that never finishes loading after Sent fails as STILL_LOADING within the bounded budget", async () => {
    klaviyo({ neverSettles: true });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { finalFailureReason: "STILL_LOADING", loadingState: true } } });
    expect(readiness(outcome).attemptDurationMs).toBeLessThan(CAMPAIGNS_ADAPTER_BUDGET_MS);
  });

  it("19. a table that never renders rows fails as not ready within its own table budget", async () => {
    klaviyo({ tableDelayMs: Number.POSITIVE_INFINITY });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "CAMPAIGNS_PAGE_NOT_READY" });
    expect(readiness(outcome).attemptDurationMs).toBeLessThan(60_000);
  });

  it("records the readiness diagnostics Copy Diagnostics needs, without auth data", async () => {
    klaviyo({ ignoredSentClicks: Number.POSITIVE_INFINITY });
    window.history.replaceState({}, "", `/omnicampaigns?appBarNav=true&startDate=${request.period.startDate}&endDate=${request.period.endDate}&token=secret`);
    const outcome = await runOnce();
    const snapshot = readiness(outcome);
    for (const key of ["client", "requestedMonth", "observedMonth", "requestedStatus", "observedStatus", "pageUrl", "pageIdentity", "loadingState", "tableReady", "rowCount", "filterApplyAttempts", "monthApplyAttempts", "settleDurationMs", "attemptDurationMs", "finalFailureReason", "stageTimings"]) expect(snapshot, key).toHaveProperty(key);
    expect(snapshot).toMatchObject({ client: "Acme Home", requestedMonth: "2026-08-01 – 2026-08-31", requestedStatus: "Sent", pageUrl: "https://www.klaviyo.com/omnicampaigns", pageIdentity: "Campaigns", tableReady: true });
    expect(JSON.stringify(outcome)).not.toContain("secret");
  });
});

describe("Top 5 Campaigns time budgets fit inside every outer limit", () => {
  it("the exported adapter budget equals the sum of its in-page stage budgets", () => {
    // The transpiled source may print 30_000 as 3e4: evaluate the literal rather than parse digits.
    const source = prepareCampaignsCaptureDocument.toString();
    const budgets = new Function(`return {${source.match(/STAGE_BUDGET_MS = \{([^}]*)\}/)![1]!}};`)() as Record<string, number>;
    const sum = Object.values(budgets).reduce((total, value) => total + value, 0);
    expect(sum).toBe(CAMPAIGNS_ADAPTER_BUDGET_MS);
  });
});
