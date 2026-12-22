-- Old malware evidence stays preserved. A stricter validation policy must not
-- silently inherit a previous clean verdict; current bytes must be revalidated
-- and a new scanner result recorded before they become downloadable again.
ALTER TABLE file_scan_records ADD COLUMN validation_policy_version integer NOT NULL DEFAULT 1 CHECK(validation_policy_version>=1);
CREATE INDEX file_scan_validation_upgrade ON file_scan_records(validation_policy_version,created_at);
