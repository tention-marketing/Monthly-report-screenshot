import type { SectionConfiguration } from "@tention/report-schema";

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
 * Weekly reports: the automatic Klaviyo sections that can be filtered to an exact seven-day range, plus Deliverability
 * (Klaviyo's rolling 30-day view, labelled as such) and Subscriber Growth. Sign-up forms, welcome flow and customer
 * split are manual, rolling or static views with no weekly meaning, so they are not part of a weekly report.
 */
export const WEEKLY_DRAFT_SECTION_CONFIGURATION: Readonly<SectionConfiguration> = {
  executive_summary: "required",
  top_campaigns: "required",
  top_flows: "required",
  month_comparison: "required",
  campaign_performance: "required",
  flow_performance: "required",
  deliverability: "required",
  campaign_metrics: "required",
  flow_metrics: "required",
  analysis: "optional",
  email_subscriber_growth: "required",
};

/** A client's saved section choices apply to weekly reports only for sections a weekly report has. */
export function weeklySectionsFor(profileSections: SectionConfiguration | null | undefined): SectionConfiguration {
  const weekly: SectionConfiguration = { ...WEEKLY_DRAFT_SECTION_CONFIGURATION };
  for (const [key, value] of Object.entries(profileSections ?? {})) if (key in weekly) weekly[key] = value;
  return weekly;
}
