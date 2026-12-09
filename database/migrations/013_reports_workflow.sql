CREATE TABLE IF NOT EXISTS reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_type ENUM('initial_training', 'review_training', 'school_visit', 'cascading') NOT NULL,
  county_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(200) NOT NULL,
  narrative_summary TEXT NULL,
  owner_user_id BIGINT UNSIGNED NOT NULL,
  status ENUM('Draft', 'Submitted - Pending Approval', 'Correction Required', 'Resubmitted', 'Approved') NOT NULL DEFAULT 'Draft',
  current_version INT UNSIGNED NOT NULL DEFAULT 0,
  is_locked TINYINT(1) NOT NULL DEFAULT 0,
  approved_at DATETIME NULL,
  approved_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_reports_county_status (county_id, status),
  KEY idx_reports_type_status (report_type, status),
  KEY idx_reports_owner (owner_user_id),
  CONSTRAINT fk_reports_county FOREIGN KEY (county_id) REFERENCES counties (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reports_owner FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reports_approved_by FOREIGN KEY (approved_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS report_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id BIGINT UNSIGNED NOT NULL,
  entity_type ENUM('training_event', 'school_visit', 'cascading_session') NOT NULL,
  entity_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_items_entity (entity_type, entity_id),
  KEY idx_report_items_report (report_id),
  CONSTRAINT fk_report_items_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS report_versions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id BIGINT UNSIGNED NOT NULL,
  version_number INT UNSIGNED NOT NULL,
  payload_json JSON NOT NULL,
  submitted_by BIGINT UNSIGNED NOT NULL,
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_versions (report_id, version_number),
  CONSTRAINT fk_report_versions_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE,
  CONSTRAINT fk_report_versions_user FOREIGN KEY (submitted_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS report_reviews (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id BIGINT UNSIGNED NOT NULL,
  version_number INT UNSIGNED NOT NULL,
  reviewer_id BIGINT UNSIGNED NOT NULL,
  action ENUM('approved', 'returned_for_correction', 'reopened', 'prereview_note') NOT NULL,
  comments VARCHAR(1000) NULL,
  reviewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_report_reviews_report (report_id, reviewed_at),
  CONSTRAINT fk_report_reviews_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE,
  CONSTRAINT fk_report_reviews_reviewer FOREIGN KEY (reviewer_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
