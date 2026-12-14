-- Weekly reports (additive only). Every existing row becomes report_type = 'monthly' and keeps its identity.
-- The existing columns already hold the canonical period: period_start/period_end, and the comparison period in
-- previous_period_start/previous_period_end. For a weekly report report_year/report_month are only the month its
-- week starts in (a storage bucket); a weekly report is identified by client + exact period dates.
ALTER TABLE report_drafts ADD COLUMN report_type TEXT NOT NULL DEFAULT 'monthly'
  CONSTRAINT report_drafts_report_type_check CHECK (report_type IN ('monthly', 'weekly'));

-- One monthly report per client and month (unchanged rule), one weekly report per client and exact week.
ALTER TABLE report_drafts DROP CONSTRAINT report_drafts_client_month_unique;
CREATE UNIQUE INDEX report_drafts_monthly_identity_uidx ON report_drafts (client_id, report_year, report_month) WHERE report_type = 'monthly';
CREATE UNIQUE INDEX report_drafts_weekly_identity_uidx ON report_drafts (client_id, period_start, period_end) WHERE report_type = 'weekly';

-- A weekly period is exactly seven days compared with the seven days immediately before it.
ALTER TABLE report_drafts ADD CONSTRAINT report_drafts_weekly_period_check CHECK (
  report_type <> 'weekly' OR (
    period_end = period_start + 6 AND previous_period_start = period_start - 7 AND previous_period_end = period_start - 1
    AND report_year = EXTRACT(YEAR FROM period_start) AND report_month = EXTRACT(MONTH FROM period_start)
  )
);

-- History browsing by type and date for many clients x 52 weeks.
CREATE INDEX report_drafts_type_period_idx ON report_drafts (report_type, period_start DESC);
