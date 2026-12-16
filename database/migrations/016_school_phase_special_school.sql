ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS school_phase VARCHAR(64) NULL AFTER sub_county,
  ADD COLUMN IF NOT EXISTS is_special_school TINYINT(1) NOT NULL DEFAULT 0 AFTER school_phase,
  ADD COLUMN IF NOT EXISTS special_school_type VARCHAR(160) NULL AFTER is_special_school;
