ALTER TABLE public."Site_Surveys"
  ADD COLUMN IF NOT EXISTS sales_emp_name text,
  ADD COLUMN IF NOT EXISTS other_photos jsonb NOT NULL DEFAULT '[]'::jsonb;

NOTIFY pgrst, 'reload schema';
