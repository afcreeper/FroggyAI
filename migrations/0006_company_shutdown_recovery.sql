-- Durable marker distinguishes a decided shutdown from an ordinary active workday.
-- A restarted worker resumes the ordered shutdown instead of asking Tod again.
ALTER TABLE company_workdays ADD COLUMN shutdown_started_at TEXT;
