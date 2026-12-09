-- Rollback Script for Migration 001 (p0_enterprise_integrity)
-- NOTE: For SQLite, restore from the timestamped backup in data/backups/exhibition-pre-p0-*.db.
-- For MySQL, run the statements below in order.

DROP TABLE IF EXISTS activity_logs;
DROP TABLE IF EXISTS customer_consents;
DROP TABLE IF EXISTS authentication_sessions;
DROP TABLE IF EXISTS roles;

ALTER TABLE whatsapp_logs
  DROP COLUMN updated_at,
  DROP COLUMN last_retry_at,
  DROP COLUMN retry_count;

ALTER TABLE enquiry_products
  DROP COLUMN category_name,
  DROP COLUMN unit_label,
  DROP COLUMN unit_price,
  DROP COLUMN sku,
  DROP COLUMN product_name;

DROP INDEX idx_enquiries_idempotency ON enquiries;
DROP INDEX idx_enquiries_mobile_exh ON enquiries;

ALTER TABLE enquiries
  DROP COLUMN updated_at,
  DROP COLUMN idempotency_key,
  DROP COLUMN field_sources,
  DROP COLUMN pincode,
  DROP COLUMN country,
  DROP COLUMN state,
  DROP COLUMN city,
  DROP COLUMN whatsapp_number;

ALTER TABLE users
  DROP COLUMN updated_at,
  DROP COLUMN last_login_at;

ALTER TABLE exhibitions
  MODIFY COLUMN status ENUM('active', 'upcoming', 'completed') NOT NULL DEFAULT 'active',
  DROP COLUMN archived_at,
  DROP COLUMN hall_stall,
  DROP COLUMN country;

DELETE FROM schema_migrations WHERE version = '001';
