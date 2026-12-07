/**
 * Every full-screen view of the panel and its logical parent — the single navigation hierarchy:
 *
 *   Clients
 *     ├─ Add Client
 *     └─ Client
 *          ├─ Client Setup (incl. Edit Client Setup, source verification, Advanced / Debug)
 *          ├─ Create Report
 *          └─ Report (also while it is loading)
 *               ├─ Automatic Capture (run screen, with its diagnostics)
 *               ├─ Manual Capture (instructions / crop / review stages)
 *               ├─ Capture Review
 *               ├─ Review & Approve All
 *               ├─ Saved Capture Review
 *               └─ Advanced / Debug (inline section; its Back collapses it)
 *
 * `component` is the React function that renders the view (the root Clients list is rendered by Home); the guard test requires a <BackNavigation> in every
 * registered component except the root, and requires every component that renders a full-screen <main> to be listed.
 */
export const VIEWS = [
  { id: "clients", component: "Home", parent: null },
  { id: "add-client", component: "AddClient", parent: "clients" },
  { id: "client", component: "ClientDetail", parent: "clients" },
  { id: "client-setup", component: "ClientSetup", parent: "client" },
  { id: "create-report", component: "CreateMonthlyReport", parent: "client" },
  { id: "report-loading", component: "App", parent: "clients" },
  { id: "report", component: "ReportDetail", parent: "client" },
  { id: "automatic-capture", component: "LocalAutomaticAcceptanceRun", parent: "report" },
  { id: "manual-capture", component: "CaptureWorkflow", parent: "report" },
  { id: "capture-review", component: "CaptureReview", parent: "report" },
  { id: "approve-all", component: "ApproveAllReview", parent: "report" },
  { id: "saved-capture-review", component: "ImportedCaptureReview", parent: "report" },
  { id: "advanced-debug", component: "ReportDetail", parent: "report" },
] as const;

export type ViewId = (typeof VIEWS)[number]["id"];
