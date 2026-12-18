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
/**
 * The live Tallow Me Pretty table (2026-12-07): Status filter already Sent, Placed Order, the month's rows fully
 * rendered — Email campaigns read "Sent", SMS campaigns read "1 of 1 sent". The client name is not used anywhere.
 */
const liveEmailSmsRows: Row[] = [
  ["Black Friday Early Access", "Sent", "Email", "Aug 27, 2026 8:00 AM", "$8,940.00"],
  ["BlackFriday_SMS_1127", "1 of 1 sent", "SMS", "Aug 27, 2026 11:00 AM", "$7,215.40"],
  ["Cyber Week Preview", "Sent", "Email", "Aug 24, 2026 9:00 AM", "$5,880.10"],
  ["VIP35_Existing", "1 of 1 sent", "SMS", "Aug 21, 2026 6:00 PM", "$4,120.00"],
  ["Gift Guide", "Sent", "Email", "Aug 18, 2026 9:00 AM", "$2,300.55"],
  ["VIP35_PS_Migrated", "1 of 1 sent", "SMS", "Aug 21, 2026 6:05 PM", "$1,875.25"],
  ["Weekend Reminder", "Sent", "Email", "Aug 9, 2026 9:00 AM", "$640.00"],
];
const LIVE_TOP5 = ["Black Friday Early Access", "BlackFriday_SMS_1127", "Cyber Week Preview", "VIP35_Existing", "Gift Guide"];

interface Model {
  rows?: Row[]; account?: string;
  savedStatus?: "All" | "Draft" | "Sent"; savedMonth?: keyof typeof SAVED_MONTH;
  pageDelayMs?: number; tableDelayMs?: number;
  statusRenderDelayMs?: number; loadingMs?: number; chipBlankMs?: number; replaceToolbar?: boolean;
  ignoredSentClicks?: number; optionStateHidden?: boolean; menuOpens?: boolean;
  monthApplyDelayMs?: number; ignoredMonthApplies?: number; revertMonthOnceAfterStatus?: boolean;
  staleRowsWhileLoading?: boolean; neverSettles?: boolean;
  /** Campaign names Klaviyo keeps showing whatever the Status filter (a genuinely non-Sent row that will not go). */
  alwaysShown?: string[];
  /** The report period this page is asked for (Weekly or Monthly) and how Klaviyo's date filter shows it. */
  target?: CampaignsCaptureRequest; periodLabel?: string;
  /** Non-campaign rows Klaviyo renders inside the rows container (before the named row, or at the end). */
  structural?: Array<{ kind: StructuralKind; before?: string }>;
  /** How the Status cell is marked up: plain text, a nested badge, or an icon whose accessible name is the status. */
  statusMarkup?: "plain" | "nested" | "aria";
  /** Campaign names Klaviyo renders with an empty Status cell (a real row whose status cannot be read). */
  blankStatusFor?: string[];
  /** Campaign names rendered as links, as Klaviyo does. */
  nameAsLink?: boolean;
  /** Alternate Klaviyo markup: a div-based [role=table] with [role=row]/[role=cell], not <table>. */
  grid?: boolean;
  /** Status chip that does not spell the selected value ("Status · 1"). */
  chipShowsCount?: boolean;
  /** Chrome zoom factor applied to every box (1 = 100%). */
  zoom?: number;
  /** The first click on the date control lands on a toolbar that Klaviyo then replaces (nothing opens). */
  replacePeriodOnFirstClick?: boolean;
  /** Placed Order cell markup: the value alone, with recipient subtext after/before it, or nested in spans. */
  placedOrderMarkup?: "plain" | "subtext" | "subtext-first" | "nested";
  /** Send date as Klaviyo prints it: with the year, or year-less ("Dec 11, 9:00 AM"). */
  sendDateFormat?: "full" | "yearless";
  /** No "Send date" column: the send date is subtext of the Campaign cell instead. */
  dateInCampaignCell?: boolean;
}
type StructuralKind = "spacer" | "skeleton" | "expansion" | "colspan-expansion" | "nested-expansion" | "filler";
const structuralRow = (kind: StructuralKind, grid: boolean) => {
  const cell = (inner = "", attrs = "") => grid ? `<div role="cell"${attrs}>${inner}</div>` : `<td${attrs}>${inner}</td>`;
  const row = (inner: string, attrs = "") => grid ? `<div role="row"${attrs}>${inner}</div>` : `<tr${attrs}>${inner}</tr>`;
  switch (kind) {
    case "spacer": return row(cell("", ` colspan="9" style="height:24px"`), ` data-kind="spacer"`);
    case "filler": return row(Array.from({ length: 9 }, () => cell()).join(""), ` data-kind="filler"`);
    case "skeleton": return row(Array.from({ length: 9 }, () => cell(`<span class="bar"></span>`)).join(""), ` class="row skeleton"`);
    case "expansion": return row([cell(), cell(), cell("SMS"), cell("Message 1 · 1 of 1 sent"), ...Array.from({ length: 5 }, () => cell())].join(""), ` aria-level="2" data-kind="expansion"`);
    case "colspan-expansion": return row(cell("Message 1 · SMS · Sent to Engaged 30d", ` colspan="9"`), ` data-kind="colspan-expansion"`);
    case "nested-expansion": return row(cell(`<table><tbody><tr><td>Message 1</td><td></td></tr></tbody></table>`, ` colspan="9"`), ` data-kind="nested-expansion"`);
  }
};
let listeners = new AbortController();
const rect = (left = 10, top = 20, width = 400, height = 40) => ({ x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

function klaviyo(model: Model = {}) {
  const rows = model.rows ?? augustRows;
  const target = model.target ?? request; const periodLabel = model.periodLabel ?? AUGUST; const grid = Boolean(model.grid);
  const savedMonths: Record<keyof typeof SAVED_MONTH, string> = { ...SAVED_MONTH, requested: periodLabel };
  const state = { status: new Set<string>(model.savedStatus && model.savedStatus !== "All" ? [model.savedStatus] : []), month: savedMonths[model.savedMonth ?? "requested"], ignoredSentClicks: model.ignoredSentClicks ?? 0, ignoredMonthApplies: model.ignoredMonthApplies ?? 0, monthReverted: false, statusApplications: 0, monthApplications: 0, periodReplacements: 0 };
  window.history.replaceState({}, "", `/omnicampaigns?appBarNav=true&startDate=${target.period.startDate}&endDate=${target.period.endDate}`);
  document.body.innerHTML = `<header><button aria-label="Account Menu">${model.account ?? "Acme Home"}</button></header><main></main>`;
  const main = document.querySelector("main")!;
  const chipText = () => state.status.size ? (model.chipShowsCount ? `Status · ${state.status.size}` : `Status: ${[...state.status].join(", ")}`) : "Status";
  const amount = (value: string) => Number(value.replace(/[^0-9.]/g, "")) || -1;
  const renderRows = (visibleStatuses: Set<string>) => {
    const source = state.month === periodLabel ? rows : julyRows;
    // Klaviyo's own Status filter groups SMS "N of N sent" under Sent (and a partial send under Sending).
    const group = (status: string) => { const counted = status.trim().match(/^(\d+) of (\d+) sent$/i); return counted ? (counted[1] === counted[2] ? "Sent" : "Sending") : /^sent$/i.test(status.trim()) ? "Sent" : status.trim(); };
    const shown = source.filter((row) => !visibleStatuses.size || visibleStatuses.has(group(row[1])) || (model.alwaysShown ?? []).includes(row[0])).sort((a, b) => amount(b[4]) - amount(a[4]));
    const td = (inner: string) => grid ? `<div role="cell">${inner}</div>` : `<td>${inner}</td>`;
    const statusCell = (row: Row) => (model.blankStatusFor ?? []).includes(row[0]) ? td("") : model.statusMarkup === "nested" ? td(`<div class="badge"><span><span>${row[1]}</span></span></div>`) : model.statusMarkup === "aria" ? td(`<span role="img" aria-label="${row[1]}"><svg></svg></span>`) : td(row[1]);
    const dateText = (value: string) => model.sendDateFormat === "yearless" ? value.replace(/, \d{4}/, ",") : value;
    const placedCell = (value: string) => { const recipients = `<div class="sub">19 recipients</div>`; return model.placedOrderMarkup === "subtext" ? td(`<div>${value}</div>\n${recipients}`) : model.placedOrderMarkup === "subtext-first" ? td(`${recipients}<div>${value}</div>`) : model.placedOrderMarkup === "nested" ? td(`<div><span><span>${value}</span></span></div>`) : td(value); };
    const nameCell = (row: Row) => td(`${model.nameAsLink ? `<a href="/campaign/${encodeURIComponent(row[0])}/reports">${row[0]}</a><div>Engaged 30d</div>` : row[0]}${model.dateInCampaignCell && row[3] ? `<div>Sent ${dateText(row[3])}</div>` : ""}`);
    const campaignRow = (row: Row) => { const cells = row.map((cell, index) => index === 0 ? nameCell(row) : index === 1 ? statusCell(row) : index === 3 ? `${model.dateInCampaignCell ? "" : td(dateText(cell))}${td("40%")}${td("2%")}` : index === 4 ? placedCell(cell) : td(cell)).join(""); return grid ? `<div role="row">${cells}</div>` : `<tr>${cells}</tr>`; };
    const extra = model.structural ?? [];
    const html = shown.flatMap((row) => [...extra.filter((item) => item.before === row[0]).map((item) => structuralRow(item.kind, grid)), campaignRow(row)]);
    html.push(...extra.filter((item) => !item.before || !shown.some((row) => row[0] === item.before)).map((item) => structuralRow(item.kind, grid)));
    document.getElementById("rows")!.innerHTML = html.join("");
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
      ${grid
    ? `<div role="table"><div role="rowgroup"><div role="row">${["Campaign", "Status", "Type", "Send date", "Open rate", "Click rate"].map((name) => `<div role="columnheader">${name}</div>`).join("")}<div role="columnheader" aria-sort="descending">Placed Order</div></div></div><div role="rowgroup" id="rows"></div></div>`
    : `<table><thead><tr><th>Campaign</th><th>Status</th><th>Type</th>${model.dateInCampaignCell ? "" : "<th>Send date</th>"}<th>Open rate</th><th>Click rate</th><th aria-sort="descending">Placed Order</th></tr></thead><tbody id="rows"></tbody></table>`}`);
    renderToolbar();
    if (model.tableDelayMs === undefined) renderRows(state.status); else if (Number.isFinite(model.tableDelayMs)) window.setTimeout(() => renderRows(state.status), model.tableDelayMs);
    wire();
  };
  const menu = { removeAttribute: (_name: string) => document.getElementById("status-menu")?.removeAttribute("hidden") } as unknown as HTMLElement;
  const wire = () => {
    const dialog = document.getElementById("dialog")!;
    let periodClicks = 0;
    const wirePeriod = () => document.getElementById("period")!.addEventListener("click", () => {
      periodClicks += 1;
      // Klaviyo re-renders the toolbar under the click: the clicked node is detached and nothing opens.
      if (model.replacePeriodOnFirstClick && periodClicks === 1) { const fresh = document.getElementById("period")!.cloneNode(true) as HTMLElement; document.getElementById("period")!.replaceWith(fresh); wirePeriod(); state.periodReplacements += 1; return; }
      dialog.removeAttribute("hidden");
    });
    wirePeriod();
    document.getElementById("apply")!.addEventListener("click", () => {
      state.monthApplications += 1;
      if (state.ignoredMonthApplies > 0) { state.ignoredMonthApplies -= 1; dialog.setAttribute("hidden", ""); return; }
      window.setTimeout(() => { state.month = periodLabel; document.getElementById("period")!.textContent = periodLabel; dialog.setAttribute("hidden", ""); renderRows(state.status); }, model.monthApplyDelayMs ?? 1_000);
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
    const table = document.querySelector("table,[role=table]")!;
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
  const zoom = model.zoom ?? 1;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return this.closest("[hidden]") ? rect(0, 0, 0, 0) : rect(10 * zoom, 20 * zoom, 400 * zoom, 40 * zoom); });
  if (model.pageDelayMs) window.setTimeout(show, model.pageDelayMs); else show();
  return state;
}

/** Runs the adapter once (one Start), as Chrome injects it, letting simulated time pass. Klaviyo's own timers are simulated too. */
async function runOnce(budgetMs = CAMPAIGNS_ADAPTER_BUDGET_MS + 20_000, target: CampaignsCaptureRequest = request, adapter: typeof prepareCampaignsCaptureDocument = prepareCampaignsCaptureDocument): Promise<CampaignsAdapterResult> {
  try {
    const injected = new Function("request", `return (${adapter.toString()})(request);`) as typeof prepareCampaignsCaptureDocument;
    const result = injected(target);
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

describe("Email \"Sent\" + SMS \"N of N sent\" rows under Status = Sent (live table shape, 2026-12-07)", () => {
  const evidenceOf = (outcome: CampaignsAdapterResult) => readiness(outcome).rowStatusEvidence as Array<Record<string, unknown>>;

  it("LIVE REGRESSION: saved Status = Sent, Email Sent + SMS 1 of 1 sent, fully rendered — PASS on one run, SMS ranked", async () => {
    const page = klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent" });
    const outcome = await runOnce();
    expect(describeOutcome(outcome)).toBe("ok");
    if (!outcome.ok) return;
    expect(outcome.evidence.rows.map((row) => [row.name, row.type, row.status])).toEqual(LIVE_TOP5.map((name) => [name, liveEmailSmsRows.find((row) => row[0] === name)![2], "Sent"]));
    expect(page.statusApplications).toBe(0);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 0, observedStatusFilter: "Status: Sent", rowCount: 7, rejectedRows: [], tableStable: true });
    expect(evidenceOf(outcome)).toEqual(expect.arrayContaining([{ campaignType: "email", rawStatus: "Sent", normalizedStatus: "SENT" }, { campaignType: "sms", rawStatus: "1 of 1 sent", normalizedStatus: "SENT" }]));
  });

  it("4 + 13. saved Status = All with Draft/Scheduled/Canceled: Sent applied, mixed Email + SMS rows accepted", async () => {
    klaviyo({ rows: [...liveEmailSmsRows, ["Holiday Draft", "Draft", "Email", "", "—"], ["Dec Teaser", "Scheduled", "SMS", "Sep 1, 2026 9:00 AM", "—"], ["Old SMS", "Canceled", "SMS", "Aug 3, 2026 9:00 AM", "—"]] });
    const outcome = await runOnce();
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome.ok && outcome.evidence.rows.map((row) => row.name)).toEqual(LIVE_TOP5);
    expect(readiness(outcome)).toMatchObject({ filterApplyAttempts: 1, rejectedRows: [] });
  });

  it("5. the mixed Email/SMS table becomes stable after a slow re-render behind a loader", async () => {
    klaviyo({ rows: [...liveEmailSmsRows, ["Holiday Draft", "Draft", "Email", "", "—"]], statusRenderDelayMs: 8_000, loadingMs: 8_000 });
    const outcome = await runOnce();
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome.ok && outcome.evidence.rows.map((row) => row.name)).toEqual(LIVE_TOP5);
  });

  it("3, 6, 7. SMS \"2 of 2 sent\", lowercase \"sent\" and padded \" Sent \" are all Sent", async () => {
    klaviyo({ savedStatus: "Sent", rows: [["Two-part SMS", "2 of 2 sent", "SMS", "Aug 12, 2026 9:00 AM", "$3,000.00"], ["Lower", "sent", "Email", "Aug 11, 2026 9:00 AM", "$2,000.00"], ["Padded", "  Sent  ", "Email", "Aug 10, 2026 9:00 AM", "$1,000.00"]] });
    const outcome = await runOnce();
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome.ok && outcome.evidence.rows.map((row) => [row.name, row.status])).toEqual([["Two-part SMS", "Sent"], ["Lower", "Sent"], ["Padded", "Sent"]]);
  });

  it("14. Status filter Sent + a real Draft row that stays: fails, naming the Draft row (not TABLE_NOT_RERENDERED)", async () => {
    klaviyo({ rows: [...liveEmailSmsRows, ["Holiday Draft", "Draft", "Email", "", "—"]], savedStatus: "Sent", alwaysShown: ["Holiday Draft"] });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { finalFailureReason: "NON_SENT_ROWS_REMAIN", observedStatusFilter: "Status: Sent", rejectedRows: [{ campaign: "Holiday Draft", campaignType: "email", rawStatus: "Draft", normalizedStatus: "DRAFT" }] } } });
    expect(outcome.ok ? "" : outcome.message).toContain('non-Sent statuses: "Draft"');
  });

  it("12. a partially sent SMS (\"1 of 2 sent\") is not treated as Sent", async () => {
    klaviyo({ rows: [...liveEmailSmsRows, ["Half SMS", "1 of 2 sent", "SMS", "Aug 15, 2026 9:00 AM", "$99,999.00"]], savedStatus: "Sent", alwaysShown: ["Half SMS"] });
    const outcome = await runOnce();
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Half SMS", campaignType: "sms", rawStatus: "1 of 2 sent", normalizedStatus: "PARTIALLY_SENT" }] } } });
  });

  it("8–10. Draft, Scheduled and Cancelled rows left in view are each rejected", async () => {
    for (const status of ["Draft", "Scheduled", "Cancelled"]) {
      klaviyo({ rows: [...liveEmailSmsRows, ["Stray", status, "Email", "Aug 15, 2026 9:00 AM", "—"]], savedStatus: "Sent", alwaysShown: ["Stray"] });
      const outcome = await runOnce();
      expect(outcome, status).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Stray", rawStatus: status }] } } });
      listeners.abort(); listeners = new AbortController(); vi.restoreAllMocks(); document.body.innerHTML = "";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] });
    }
  }, 30_000);

  it("16. a month that never applies still fails (mixed Email + SMS rows do not loosen the month)", async () => {
    klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent", savedMonth: "july", ignoredMonthApplies: Number.POSITIVE_INFINITY });
    expect(await runOnce()).toMatchObject({ ok: false, code: "REPORT_PERIOD_NOT_CONFIRMED", diagnostics: { topCampaigns: { finalFailureReason: "WRONG_MONTH_REMAINED" } } });
  });

  it("17. a wrong account still fails at once with mixed Email + SMS rows", async () => {
    klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent", account: "Other Brand" });
    expect(await runOnce()).toMatchObject({ ok: false, code: "CAMPAIGNS_ACCOUNT_UNPROVEN" });
  });
});

/**
 * Live 2026-12-18: two Weekly accounts, Klaviyo visibly on the week, Status = Sent, Placed Order, every row "Sent" or
 * "1 of 1 sent" — yet 5/5 attempts failed TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED (TABLE_NOT_RERENDERED; non-Sent
 * statuses: ""). The old reader took EVERY visible row with a cell as a campaign and read `cells[statusIndex] ?? ""`,
 * so a row without campaign identity read "". These fixtures are the two live tables (generic names, no client
 * logic) plus the non-campaign rows Klaviyo can render among them.
 */
const WEEK_A: CampaignsCaptureRequest = { ...request, period: { startDate: "2026-12-09", endDate: "2026-12-15" } };
const WEEK_B: CampaignsCaptureRequest = { ...request, period: { startDate: "2026-12-10", endDate: "2026-12-16" } };
const weekARows: Row[] = [
  ["Christmas Cutoff SMS (12/15)", "1 of 1 sent", "SMS", "Dec 15, 2026 10:00 AM", "$412.30"],
  ["Christmas Cutoff Email (12/15)", "1 of 1 sent", "Email", "Dec 15, 2026 8:00 AM", "$1,204.10"],
  ["Holiday Promo 3 (12/11)", "Sent", "Email", "Dec 11, 2026 9:00 AM", "$860.00"],
  ["Holiday Promo 2 (12/9)", "Sent", "Email", "Dec 9, 2026 9:00 AM", "$530.75"],
];
const weekBRows: Row[] = [
  ["Last Ship Day SMS", "1 of 1 sent", "SMS", "Dec 16, 2026 11:00 AM", "$2,310.00"],
  ["Gift Card Reminder", "1 of 1 sent", "SMS", "Dec 14, 2026 6:00 PM", "$1,120.40"],
  ["Restock Alert", "1 of 1 sent", "Email", "Dec 12, 2026 9:00 AM", "$980.00"],
  ["Holiday Gift Guide", "Sent", "Email", "Dec 10, 2026 9:00 AM", "$455.25"],
  ["Weekend Flash", "1 of 1 sent", "SMS", "Dec 13, 2026 10:00 AM", "$140.00"],
];
const WEEK_A_MODEL: Model = { target: WEEK_A, periodLabel: "Dec 9-15, 2026", rows: weekARows, savedStatus: "Sent", chipShowsCount: true, nameAsLink: true, zoom: 0.5,
  structural: [{ kind: "expansion", before: "Christmas Cutoff Email (12/15)" }, { kind: "colspan-expansion", before: "Holiday Promo 3 (12/11)" }, { kind: "filler" }] };
const WEEK_B_MODEL: Model = { target: WEEK_B, periodLabel: "Dec 10-16, 2026", rows: weekBRows, savedStatus: "Sent", chipShowsCount: true, nameAsLink: true, zoom: 0.5,
  structural: [{ kind: "spacer", before: "Last Ship Day SMS" }, { kind: "filler" }] };
const names = (outcome: CampaignsAdapterResult) => outcome.ok ? outcome.evidence.rows.map((row) => row.name) : describeOutcome(outcome);
const byRevenue = (rows: Row[]) => [...rows].sort((a, b) => Number(b[4].replace(/[^0-9.]/g, "")) - Number(a[4].replace(/[^0-9.]/g, ""))).map((row) => row[0]).slice(0, TOP_CAMPAIGN_ROW_COUNT);
const rowDiagnostics = (outcome: CampaignsAdapterResult) => readiness(outcome).rowDiagnostics as Array<Record<string, unknown>>;
const resetPage = () => { listeners.abort(); listeners = new AbortController(); vi.restoreAllMocks(); document.body.innerHTML = ""; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame"] }); };

describe("Top Campaigns shared row parser: real campaign rows + semantic Status (Weekly and Monthly)", () => {
  it("19 / FIXTURE A. Weekly Dec 9-15 — SMS + Email \"1 of 1 sent\" and Email \"Sent\", with non-campaign rows — PASS on one run", async () => {
    const page = klaviyo(WEEK_A_MODEL);
    const outcome = await runOnce(undefined, WEEK_A);
    expect(names(outcome)).toEqual(byRevenue(weekARows));
    expect(page.statusApplications).toBe(0);
    expect(outcome.ok && outcome.evidence.rows.map((row) => [row.type, row.status])).toEqual([["Email", "Sent"], ["Email", "Sent"], ["Email", "Sent"], ["SMS", "Sent"]]);
    expect(outcome.ok && outcome.observedPeriod).toEqual(WEEK_A.period);
    expect(readiness(outcome)).toMatchObject({ rowCount: 4, rejectedRows: [], structuralRowCount: 3 });
    // Per-row proof for Copy Diagnostics: every real row's raw status and where it came from; structural rows named as such.
    expect(rowDiagnostics(outcome).filter((row) => row.realCampaignRow).map((row) => [row.campaignName, row.rawStatus, row.statusSource])).toEqual([
      ["Christmas Cutoff Email (12/15)", "1 of 1 sent", "visible-text"], ["Holiday Promo 3 (12/11)", "Sent", "visible-text"], ["Holiday Promo 2 (12/9)", "Sent", "visible-text"], ["Christmas Cutoff SMS (12/15)", "1 of 1 sent", "visible-text"]]);
    expect(rowDiagnostics(outcome).filter((row) => !row.realCampaignRow).map((row) => row.structuralReason)).toEqual(["expansion-child", "spanning-cell", "no-campaign-identity"]);
  });

  it("19 / FIXTURE B. Weekly Dec 10-16 — several \"1 of 1 sent\" rows with spacer and filler rows — PASS on one run", async () => {
    klaviyo(WEEK_B_MODEL);
    const outcome = await runOnce(undefined, WEEK_B);
    expect(names(outcome)).toEqual(byRevenue(weekBRows));
    expect(readiness(outcome)).toMatchObject({ rowCount: 5, rejectedRows: [] });
  });

  it("1–4. Sent, 1 of 1 sent, 2 of 2 sent and a mixed table are all fully Sent", async () => {
    klaviyo({ target: WEEK_A, periodLabel: "Dec 9-15, 2026", savedStatus: "Sent", rows: [["Email", "Sent", "Email", "Dec 10, 2026 9:00 AM", "$300.00"], ["One SMS", "1 of 1 sent", "SMS", "Dec 11, 2026 9:00 AM", "$200.00"], ["Two SMS", "2 of 2 sent", "SMS", "Dec 12, 2026 9:00 AM", "$100.00"]] });
    const outcome = await runOnce(undefined, WEEK_A);
    expect(names(outcome)).toEqual(["Email", "One SMS", "Two SMS"]);
  });

  it("5. a status nested inside badge spans is read from its nested visible text", async () => {
    klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent", statusMarkup: "nested" });
    const outcome = await runOnce();
    expect(names(outcome)).toEqual(LIVE_TOP5);
  });

  it("6. an icon-only status is read from its accessible name", async () => {
    klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent", statusMarkup: "aria" });
    const outcome = await runOnce();
    expect(names(outcome)).toEqual(LIVE_TOP5);
    expect(rowDiagnostics(outcome).every((row) => row.statusSource === "accessible-name")).toBe(true);
  });

  it("7. alternate Klaviyo markup ([role=table] / [role=row] / [role=cell]) with structural rows", async () => {
    klaviyo({ ...WEEK_A_MODEL, grid: true });
    const outcome = await runOnce(undefined, WEEK_A);
    expect(names(outcome)).toEqual(byRevenue(weekARows));
  });

  it("8–10. spacer, filler, skeleton, expansion-child and spanning rows are ignored, never validated as campaigns", async () => {
    for (const kind of ["spacer", "filler", "skeleton", "expansion", "colspan-expansion", "nested-expansion"] as const) {
      klaviyo({ rows: liveEmailSmsRows, savedStatus: "Sent", structural: [{ kind, before: "Cyber Week Preview" }, { kind }] });
      const outcome = await runOnce();
      expect(names(outcome), kind).toEqual(LIVE_TOP5);
      expect(readiness(outcome).rejectedRows, kind).toEqual([]);
      resetPage();
    }
  });

  it("11. a REAL campaign row whose status cannot be read still blocks — naming the campaign, rawStatus \"\" and statusSource none", async () => {
    klaviyo({ ...WEEK_A_MODEL, blankStatusFor: ["Holiday Promo 3 (12/11)"] });
    const outcome = await runOnce(undefined, WEEK_A);
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Holiday Promo 3 (12/11)", rawStatus: "", statusSource: "none", normalizedStatus: "UNKNOWN" }] } } });
    expect(outcome.ok ? "" : outcome.message).toContain('campaignName: Holiday Promo 3 (12/11), rawStatus: "", statusSource: none');
  });

  it("12–16. Draft, Scheduled, Cancelled, 0 of 1 sent and 1 of 2 sent real rows still fail", async () => {
    for (const [status, normalized] of [["Draft", "DRAFT"], ["Scheduled", "SCHEDULED"], ["Cancelled", "CANCELLED"], ["0 of 1 sent", "PARTIALLY_SENT"], ["1 of 2 sent", "PARTIALLY_SENT"]] as const) {
      klaviyo({ ...WEEK_A_MODEL, rows: [...weekARows, ["Stray", status, "SMS", "Dec 12, 2026 9:00 AM", "$9,999.00"]], alwaysShown: ["Stray"] });
      const outcome = await runOnce(undefined, WEEK_A);
      expect(outcome, status).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Stray", rawStatus: status, normalizedStatus: normalized }] } } });
      resetPage();
    }
  }, 30_000);

  it("17. Sent re-render replaces every row (and the structural rows) — the fresh table is read, never a stale row", async () => {
    const page = klaviyo({ ...WEEK_A_MODEL, savedStatus: "All", chipShowsCount: false, rows: [...weekARows, ["Old Draft", "Draft", "Email", "", "—"]], statusRenderDelayMs: 4_000, loadingMs: 4_000, structural: [{ kind: "skeleton" }, { kind: "expansion", before: "Christmas Cutoff Email (12/15)" }] });
    const outcome = await runOnce(undefined, WEEK_A);
    expect(names(outcome)).toEqual(byRevenue(weekARows));
    expect(page.statusApplications).toBe(1);
  });

  it("18. the date control is replaced by a toolbar re-render under the first click — re-queried and the exact week still proven", async () => {
    const page = klaviyo({ ...WEEK_B_MODEL, savedMonth: "july", replacePeriodOnFirstClick: true });
    const outcome = await runOnce(undefined, WEEK_B);
    expect(names(outcome)).toEqual(byRevenue(weekBRows));
    expect(page.periodReplacements).toBe(1);
    expect(page.monthApplications).toBe(1);
    expect(document.getElementById("period")).toHaveTextContent("Dec 10-16, 2026");
  });

  it("20. Monthly regression: the August table with structural rows ranks the same Top 5, and a non-Sent row still blocks", async () => {
    const page = klaviyo({ structural: [{ kind: "spacer", before: "Summer Clearance" }, { kind: "filler" }] });
    const monthly = await runOnce();
    expect(names(monthly)).toEqual(TOP5);
    expect(page.statusApplications).toBe(1);
    expect(monthly.ok && monthly.observedPeriod).toEqual(request.period);
    resetPage();
    klaviyo({ rows: [...augustRows], savedStatus: "Sent", alwaysShown: ["Recliner promo"], structural: [{ kind: "filler" }] });
    expect(await runOnce()).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Recliner promo", rawStatus: "Canceled" }] } } });
  });

  it("21–22. Chrome zoom 50%, 67%, 80%, 90% and 100% read the same rows and statuses", async () => {
    for (const zoom of [0.5, 0.67, 0.8, 0.9, 1]) {
      klaviyo({ ...WEEK_A_MODEL, zoom });
      const outcome = await runOnce(undefined, WEEK_A);
      expect(names(outcome), `zoom ${zoom}`).toEqual(byRevenue(weekARows));
      resetPage();
    }
  });
});

/**
 * Live 2026-12-18 (Weekly Dec 10-16, zoom 0.5, viewport 2104×1588): Status = Sent proven, Placed Order shown, six rows
 * with monetary values — yet TOP_CAMPAIGNS_NO_DATA ("No Sent campaigns with a visible Placed Order value"). The page
 * shapes below are the ones under which the committed adapter (fc181f2) rejects every visible row.
 */
const WEEK_C: CampaignsCaptureRequest = { ...request, period: { startDate: "2026-12-10", endDate: "2026-12-16" } };
const weekCRows: Row[] = [
  ["Campaign A", "Sent", "Email", "Dec 11, 2026 9:00 AM", "$1,293.77"],
  ["Campaign B", "1 of 1 sent", "SMS", "Dec 12, 2026 10:00 AM", "$733.11"],
  ["Campaign C", "1 of 1 sent", "SMS", "Dec 13, 2026 11:00 AM", "$299.33"],
  ["Campaign D", "1 of 1 sent", "Email", "Dec 14, 2026 9:00 AM", "$210.49"],
  ["Campaign E", "1 of 1 sent", "SMS", "Dec 15, 2026 6:00 PM", "$168.39"],
  ["Campaign F", "1 of 1 sent", "Email", "Dec 16, 2026 8:00 AM", "$83.52"],
  ["Campaign G", "1 of 1 sent", "SMS", "Dec 10, 2026 7:00 AM", "—"],
];
const WEEK_C_TOP5 = ["Campaign A", "Campaign B", "Campaign C", "Campaign D", "Campaign E"];
const WEEK_C_MODEL: Model = { target: WEEK_C, periodLabel: "Dec 10-16, 2026", rows: weekCRows, savedStatus: "Sent", chipShowsCount: true, nameAsLink: true, zoom: 0.5, placedOrderMarkup: "subtext", structural: [{ kind: "filler" }] };
const rankingRowsOf = (outcome: CampaignsAdapterResult) => (outcome.ok ? (outcome.targetRect.ranking as { rankingRows: Array<Record<string, unknown>> }).rankingRows : (outcome.diagnostics as { rankingRows: Array<Record<string, unknown>> }).rankingRows);

describe("Top Campaigns Placed Order + ranking from the shared parsed row (live Weekly NO_DATA, 2026-12-18)", () => {
  for (const [label, shape] of [["value + recipient subtext", {}], ["year-less send dates", { sendDateFormat: "yearless" }], ["send date in the Campaign cell (no Send date column)", { dateInCampaignCell: true }], ["year-less date in the Campaign cell", { dateInCampaignCell: true, sendDateFormat: "yearless" }]] as const) {
    it(`LIVE FIXTURE (${label}): six monetary rows rank — Top 5 by Placed Order descending, "—" row excluded`, async () => {
      klaviyo({ ...WEEK_C_MODEL, ...shape });
      const outcome = await runOnce(undefined, WEEK_C);
      expect(names(outcome)).toEqual(WEEK_C_TOP5);
      if (!outcome.ok) return;
      expect(outcome.evidence.rows.map((row) => row.placedOrderValue)).toEqual([1293.77, 733.11, 299.33, 210.49, 168.39]);
      expect(outcome.evidence.rows.map((row) => row.sendDate)).toEqual(["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]);
      expect(outcome.evidence.eligibleRowCount).toBe(6);
      expect((outcome.targetRect.ranking as { placedOrderDisplay: string[] }).placedOrderDisplay).toEqual(["$1,293.77", "$733.11", "$299.33", "$210.49", "$168.39"]);
      const rows = rankingRowsOf(outcome);
      expect(rows.find((row) => row.campaignName === "Campaign A")).toMatchObject({ rawPlacedOrder: "$1,293.77 19 recipients", parsedPlacedOrder: 1293.77, placedOrderDisplay: "$1,293.77", qualifying: true, rejectionReason: null });
      expect(rows.find((row) => row.campaignName === "Campaign G")).toMatchObject({ rawPlacedOrder: "— 19 recipients", parsedPlacedOrder: null, qualifying: false });
    });
  }

  it("4. recipient subtext BEFORE the value: the currency-marked value is read, never \"19\"", async () => {
    klaviyo({ ...WEEK_C_MODEL, placedOrderMarkup: "subtext-first" });
    const outcome = await runOnce(undefined, WEEK_C);
    expect(names(outcome)).toEqual(WEEK_C_TOP5);
    expect(outcome.ok && outcome.evidence.rows[0]!.placedOrderValue).toBe(1293.77);
  });

  it("5 + 6. nested metric markup, mapped by the \"Placed Order\" header (Placed Order is the last column, not a fixed index)", async () => {
    klaviyo({ ...WEEK_C_MODEL, placedOrderMarkup: "nested", grid: true });
    expect(names(await runOnce(undefined, WEEK_C))).toEqual(WEEK_C_TOP5);
  });

  it("8. zoom 50% / 67% / 80% / 90% / 100% rank the same rows", async () => {
    for (const zoom of [0.5, 0.67, 0.8, 0.9, 1]) {
      klaviyo({ ...WEEK_C_MODEL, zoom });
      expect(names(await runOnce(undefined, WEEK_C)), `zoom ${zoom}`).toEqual(WEEK_C_TOP5);
      resetPage();
    }
  });

  it("3 + 10. a confirmed $0.00 row qualifies (ranked last); \"—\" rows do not", async () => {
    klaviyo({ ...WEEK_C_MODEL, rows: [["Zero", "Sent", "Email", "Dec 12, 2026 9:00 AM", "$0.00"], ["Some", "1 of 1 sent", "SMS", "Dec 12, 2026 9:00 AM", "$12.00"], ["None", "Sent", "Email", "Dec 13, 2026 9:00 AM", "—"]] });
    const outcome = await runOnce(undefined, WEEK_C);
    expect(outcome.ok && outcome.evidence.rows.map((row) => [row.name, row.placedOrderValue])).toEqual([["Some", 12], ["Zero", 0]]);
  });

  it("13. a Draft row with a monetary value is rejected (status filter still blocks it)", async () => {
    klaviyo({ ...WEEK_C_MODEL, rows: [...weekCRows, ["Draft $", "Draft", "Email", "Dec 12, 2026 9:00 AM", "$9,999.00"]], alwaysShown: ["Draft $"] });
    expect(await runOnce(undefined, WEEK_C)).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_STATUS_FILTER_NOT_APPLIED", diagnostics: { topCampaigns: { rejectedRows: [{ campaign: "Draft $", rawStatus: "Draft" }] } } });
  });

  it("20. genuine NO_DATA only when no row has a Placed Order value — and it says why for every row", async () => {
    klaviyo({ ...WEEK_C_MODEL, rows: weekCRows.map((row) => [row[0], row[1], row[2], row[3], "—"] as Row) });
    const outcome = await runOnce(undefined, WEEK_C);
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_NO_DATA", diagnostics: { topCampaigns: { finalFailureReason: "NO_QUALIFYING_CAMPAIGNS" } } });
    expect(outcome.ok ? "" : outcome.message).toContain("no-placed-order-value ×7");
    expect(rankingRowsOf(outcome)).toHaveLength(7);
    expect(rankingRowsOf(outcome).every((row) => row.rejectionReason === "no-placed-order-value" && row.qualifying === false)).toBe(true);
  });

  it("visible monetary rows whose send date cannot be read are ROWS_UNREADABLE, naming each row — never NO_DATA", async () => {
    klaviyo({ ...WEEK_C_MODEL, rows: weekCRows.map((row) => [row[0], row[1], row[2], "Recently", row[4]] as Row) });
    const outcome = await runOnce(undefined, WEEK_C);
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_ROWS_UNREADABLE", diagnostics: { topCampaigns: { finalFailureReason: "ROWS_UNREADABLE" } } });
    expect(outcome.ok ? "" : outcome.message).toContain('Campaign A → send-date-unparsed (Placed Order "$1,293.77 19 recipients", send date "Recently")');
  });

  it("year-less dates outside the report period never qualify (no year is guessed into range)", async () => {
    klaviyo({ ...WEEK_C_MODEL, sendDateFormat: "yearless", rows: weekCRows.map((row) => [row[0], row[1], row[2], "Nov 2, 2026 9:00 AM", row[4]] as Row) });
    const outcome = await runOnce(undefined, WEEK_C);
    expect(outcome).toMatchObject({ ok: false, code: "TOP_CAMPAIGNS_ROWS_UNREADABLE" });
    expect(rankingRowsOf(outcome)[0]).toMatchObject({ rawSendDate: "Nov 2, 9:00 AM", parsedSendDay: null, rejectionReason: "send-date-outside-period", qualifying: false });
    expect(outcome.ok ? "" : outcome.message).toContain("send-date-outside-period ×6");
  });

  it("year-less dates, MONTHLY regression: the August Top 5 is unchanged", async () => {
    klaviyo({ sendDateFormat: "yearless", placedOrderMarkup: "subtext" });
    const outcome = await runOnce();
    expect(names(outcome)).toEqual(TOP5);
    expect(outcome.ok && outcome.evidence.rows.map((row) => row.sendDate)).toEqual(["2026-08-14", "2026-08-20", "2026-08-28", "2026-08-23", "2026-08-05"]);
  });

  it("year-less dates, WEEKLY cross-year week Dec 28 – Jan 3: Dec 30 → 2026 and Jan 2 → 2027; Jan 5 never qualifies", async () => {
    const span: CampaignsCaptureRequest = { ...request, period: { startDate: "2026-12-28", endDate: "2027-01-03" } };
    const rows: Row[] = [["NYE Sale", "Sent", "Email", "Dec 30, 2026 9:00 AM", "$900.00"], ["New Year SMS", "1 of 1 sent", "SMS", "Jan 2, 2027 10:00 AM", "$450.00"], ["Late Stray", "Sent", "Email", "Jan 5, 2027 9:00 AM", "$10.00"]];
    klaviyo({ target: span, periodLabel: "Dec 28, 2026 – Jan 3, 2027", rows, savedStatus: "Sent", sendDateFormat: "yearless", nameAsLink: true });
    const outcome = await runOnce(undefined, span);
    expect(describeOutcome(outcome)).toBe("ok");
    expect(outcome.ok && outcome.evidence.rows.map((row) => [row.name, row.sendDate])).toEqual([["NYE Sale", "2026-12-30"], ["New Year SMS", "2027-01-02"]]);
    expect(rankingRowsOf(outcome).find((row) => row.campaignName === "Late Stray")).toMatchObject({ rawSendDate: "Jan 5, 9:00 AM", qualifying: false, rejectionReason: "send-date-outside-period" });
  });

  it("17 + 18. Monthly regression with value subtext and structural rows: the same August Top 5", async () => {
    klaviyo({ placedOrderMarkup: "subtext", structural: [{ kind: "spacer", before: "Summer Clearance" }, { kind: "filler" }] });
    const outcome = await runOnce();
    expect(names(outcome)).toEqual(TOP5);
    expect(outcome.ok && outcome.evidence.rows.map((row) => row.placedOrderValue)).toEqual([9800, 6400, 4210.5, 2980.75, 1050.25]);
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
