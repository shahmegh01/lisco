-- Rollback Script for Migration 002 (p1_crm_and_followups)
-- NOTE: For SQLite, restore from data/backups/exhibition-pre-p1-*.db.
-- For MySQL, run the statements below in order.

DROP TABLE IF EXISTS enquiry_notes;
DROP TABLE IF EXISTS enquiry_followups;

ALTER TABLE products DROP COLUMN updated_at;
ALTER TABLE categories DROP COLUMN is_active;

DELETE FROM schema_migrations WHERE version = '002';
