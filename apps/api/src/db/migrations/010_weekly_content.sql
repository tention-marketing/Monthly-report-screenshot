-- Weekly-v2 report content (additive only). Holds a weekly report's template version and its optional Next week's Plan.
-- NULL for every monthly report and for weekly reports created before weekly-v2 (their stored weekly-v1 PDFs are kept).
ALTER TABLE report_drafts ADD COLUMN weekly_content JSONB NULL;
ALTER TABLE report_drafts ADD CONSTRAINT report_drafts_weekly_content_check CHECK (report_type = 'weekly' OR weekly_content IS NULL);
