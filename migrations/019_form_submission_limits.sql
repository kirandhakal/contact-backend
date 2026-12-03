ALTER TABLE forms
  ADD COLUMN IF NOT EXISTS max_daily_submissions integer CHECK (max_daily_submissions > 0),
  ADD COLUMN IF NOT EXISTS max_total_submissions integer CHECK (max_total_submissions > 0);
