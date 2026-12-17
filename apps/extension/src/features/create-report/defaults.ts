import { WEEKLY_SECTION_CONFIGURATION, type SectionConfiguration } from "@tention/report-schema";

export const DEFAULT_DRAFT_SECTION_CONFIGURATION: Readonly<SectionConfiguration> = {
  executive_summary: "required",
  top_campaigns: "required",
  top_flows: "required",
  month_comparison: "required",
  campaign_performance: "required",
  flow_performance: "required",
  signup_form: "optional",
  welcome_flow: "optional",
  customer_split: "optional",
  deliverability: "required",
  campaign_metrics: "required",
  flow_metrics: "required",
  analysis: "optional",
  next_month_plan: "optional",
  // Section 10. New drafts include it; drafts created before it keep their nine sections until it is enabled explicitly.
  email_subscriber_growth: "required",
};

/**
 * Weekly reports use the weekly-v2 contract (Weekly Summary, Overview previous + current week, Top Campaigns, Top Flows,
 * optional Next week's Plan). The backend stores exactly this contract on every new weekly report; Monthly's sections and
 * a client's monthly section choices never apply to weekly reports.
 */
export const WEEKLY_DRAFT_SECTION_CONFIGURATION: Readonly<SectionConfiguration> = WEEKLY_SECTION_CONFIGURATION;

export function weeklySectionsFor(_profileSections?: SectionConfiguration | null): SectionConfiguration {
  return { ...WEEKLY_SECTION_CONFIGURATION };
}
