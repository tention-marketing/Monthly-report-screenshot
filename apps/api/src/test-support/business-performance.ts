import type { BusinessPerformanceEvidence } from "@tention/report-schema";

/**
 * Business performance summary values exactly as Klaviyo Home rendered them as DOM text (Sep 1–30,
 * 2026). Test evidence only: a report's cover always comes from its own Executive Summary capture.
 */
export const SUMMARY_EVIDENCE: BusinessPerformanceEvidence = {
  totalRevenue: "$584,032.35", totalAttributedRevenue: "$173,849.26", emailAttributedRevenue: "$156,674.44", smsAttributedRevenue: "$17,174.82",
  campaignRevenue: "$56,527.51", flowRevenue: "$117,321.75", visiblePeriodText: "Sep 1, 2026 - Sep 30, 2026",
};

/** Weekly-v2 evidence: the same card values plus Klaviyo's printed campaign/flow shares (56,527.51 / 173,849.26 = 32.52%). */
export const WEEKLY_SUMMARY_EVIDENCE: BusinessPerformanceEvidence = { ...SUMMARY_EVIDENCE, visiblePeriodText: "Dec 7, 2026 - Dec 13, 2026", campaignRevenueShare: "32.52%", flowRevenueShare: "67.48%" };
/** The previous week's card (any verified values; only its period and image are shown in the weekly report). */
export const PREVIOUS_WEEK_EVIDENCE: BusinessPerformanceEvidence = { ...SUMMARY_EVIDENCE, visiblePeriodText: "Nov 30, 2026 - Dec 6, 2026", campaignRevenueShare: "32.52%", flowRevenueShare: "67.48%" };

/**
 * The weekly reference report's values (Business performance summary, Dec 1–7, 2026 and Nov 24–30, 2026), exactly as
 * Klaviyo printed them. Used for the weekly-v2 visual fixture and summary tests only.
 */
export const REFERENCE_WEEK_EVIDENCE: BusinessPerformanceEvidence = {
  totalRevenue: "$285,275.76", totalAttributedRevenue: "$58,865.92", emailAttributedRevenue: "$53,574.70", smsAttributedRevenue: "$5,291.22",
  campaignRevenue: "$25,771.47", flowRevenue: "$33,094.45", visiblePeriodText: "Dec 1, 2026 - Dec 7, 2026", campaignRevenueShare: "43.78%", flowRevenueShare: "56.22%",
};
export const REFERENCE_PREVIOUS_WEEK_EVIDENCE: BusinessPerformanceEvidence = {
  totalRevenue: "$268,108.04", totalAttributedRevenue: "$58,059.57", emailAttributedRevenue: "$41,990.93", smsAttributedRevenue: "$16,068.64",
  campaignRevenue: "$31,594.12", flowRevenue: "$26,465.45", visiblePeriodText: "Nov 24, 2026 - Nov 30, 2026", campaignRevenueShare: "54.42%", flowRevenueShare: "45.58%",
};
