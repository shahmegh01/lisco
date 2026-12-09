-- Digital Exhibition Lead Management System - MySQL 8.0+ Schema

CREATE DATABASE IF NOT EXISTS exhibition_leads CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE exhibition_leads;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(32) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(60) NOT NULL UNIQUE,
  description VARCHAR(255) DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS exhibitions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  code VARCHAR(60) NOT NULL UNIQUE,
  venue VARCHAR(255) NOT NULL,
  city VARCHAR(120) DEFAULT '',
  country VARCHAR(120) DEFAULT '',
  hall_stall VARCHAR(160) DEFAULT '',
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status ENUM('active', 'upcoming', 'completed', 'cancelled') NOT NULL DEFAULT 'active',
  description TEXT,
  archived_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(140) NOT NULL,
  email VARCHAR(160) NOT NULL UNIQUE,
  username VARCHAR(80) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  phone VARCHAR(40) DEFAULT '',
  role ENUM('admin', 'salesperson') NOT NULL DEFAULT 'salesperson',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  assigned_exhibition_id INT NULL,
  last_login_at DATETIME NULL,
  updated_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_exhibition FOREIGN KEY (assigned_exhibition_id) REFERENCES exhibitions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS authentication_sessions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  jti VARCHAR(80) NOT NULL UNIQUE,
  user_id INT NOT NULL,
  ip_address VARCHAR(80) DEFAULT '',
  user_agent VARCHAR(255) DEFAULT '',
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sessions_user (user_id),
  CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS exhibition_salespeople (
  exhibition_id INT NOT NULL,
  user_id INT NOT NULL,
  assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (exhibition_id, user_id),
  CONSTRAINT fk_es_exhibition FOREIGN KEY (exhibition_id) REFERENCES exhibitions(id) ON DELETE CASCADE,
  CONSTRAINT fk_es_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS categories (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  description VARCHAR(255) DEFAULT '',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  category_id INT NULL,
  sku VARCHAR(80) NOT NULL UNIQUE,
  name VARCHAR(180) NOT NULL,
  description TEXT,
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  unit_label VARCHAR(50) DEFAULT 'Unit',
  image_url VARCHAR(500) DEFAULT '',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  updated_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_product_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS enquiries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_code VARCHAR(40) NOT NULL UNIQUE,
  exhibition_id INT NOT NULL,
  salesperson_id INT NOT NULL,
  company_name VARCHAR(200) NOT NULL,
  contact_name VARCHAR(160) NOT NULL,
  mobile VARCHAR(40) NOT NULL,
  whatsapp_number VARCHAR(40) DEFAULT '',
  email VARCHAR(160) DEFAULT '',
  designation VARCHAR(120) DEFAULT '',
  website VARCHAR(255) DEFAULT '',
  address TEXT,
  city VARCHAR(120) DEFAULT '',
  state VARCHAR(120) DEFAULT '',
  country VARCHAR(120) DEFAULT '',
  pincode VARCHAR(30) DEFAULT '',
  notes TEXT,
  scan_method ENUM('qr', 'ocr', 'manual') NOT NULL DEFAULT 'manual',
  raw_scan_text TEXT,
  field_sources TEXT,
  whatsapp_consent TINYINT(1) NOT NULL DEFAULT 1,
  idempotency_key VARCHAR(120) NULL,
  status ENUM('new', 'contacted', 'qualified', 'closed') NOT NULL DEFAULT 'new',
  updated_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE INDEX idx_enquiries_idempotency (idempotency_key),
  INDEX idx_enquiries_exhibition (exhibition_id),
  INDEX idx_enquiries_salesperson (salesperson_id),
  INDEX idx_enquiries_mobile_exh (exhibition_id, mobile),
  INDEX idx_enquiries_created (created_at),
  CONSTRAINT fk_enquiry_exhibition FOREIGN KEY (exhibition_id) REFERENCES exhibitions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_enquiry_salesperson FOREIGN KEY (salesperson_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS enquiry_products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_id INT NOT NULL,
  product_id INT NOT NULL,
  product_name VARCHAR(180) DEFAULT '',
  sku VARCHAR(80) DEFAULT '',
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  unit_label VARCHAR(50) DEFAULT 'Unit',
  category_name VARCHAR(120) DEFAULT '',
  quantity INT NOT NULL DEFAULT 1,
  requirement_notes VARCHAR(500) DEFAULT '',
  CONSTRAINT fk_ep_enquiry FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
  CONSTRAINT fk_ep_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS enquiry_followups (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_id INT NOT NULL,
  user_id INT NULL,
  followup_type VARCHAR(40) NOT NULL DEFAULT 'call',
  scheduled_at DATETIME NULL,
  outcome VARCHAR(160) DEFAULT '',
  notes TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_followups_enquiry (enquiry_id),
  CONSTRAINT fk_fu_enquiry FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
  CONSTRAINT fk_fu_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS enquiry_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_id INT NOT NULL,
  user_id INT NULL,
  note TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_notes_enquiry (enquiry_id),
  CONSTRAINT fk_note_enquiry FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
  CONSTRAINT fk_note_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS customer_consents (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_id INT NOT NULL,
  phone VARCHAR(40) NOT NULL,
  consent_granted TINYINT(1) NOT NULL DEFAULT 1,
  consent_source VARCHAR(60) NOT NULL DEFAULT 'stall_form',
  captured_by INT NULL,
  captured_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_consent_enquiry FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
  CONSTRAINT fk_consent_user FOREIGN KEY (captured_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS whatsapp_templates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  meta_template_name VARCHAR(120) NOT NULL,
  language_code VARCHAR(20) NOT NULL DEFAULT 'en',
  body TEXT NOT NULL,
  approval_status ENUM('approved', 'pending', 'rejected') NOT NULL DEFAULT 'approved',
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS whatsapp_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  enquiry_id INT NOT NULL,
  template_id INT NULL,
  recipient_phone VARCHAR(40) NOT NULL,
  recipient_name VARCHAR(160) NOT NULL,
  message_body TEXT NOT NULL,
  provider_message_id VARCHAR(140) DEFAULT '',
  delivery_status ENUM('queued', 'sent', 'delivered', 'read', 'failed') NOT NULL DEFAULT 'queued',
  error_message TEXT,
  mode ENUM('sandbox', 'cloud') NOT NULL DEFAULT 'sandbox',
  retry_count INT NOT NULL DEFAULT 0,
  last_retry_at DATETIME NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at DATETIME NULL,
  read_at DATETIME NULL,
  updated_at DATETIME NULL,
  CONSTRAINT fk_wa_enquiry FOREIGN KEY (enquiry_id) REFERENCES enquiries(id) ON DELETE CASCADE,
  CONSTRAINT fk_wa_template FOREIGN KEY (template_id) REFERENCES whatsapp_templates(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  actor_user_id INT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id INT NULL,
  action VARCHAR(80) NOT NULL,
  details_json TEXT,
  ip_address VARCHAR(80) DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_activity_entity (entity_type, entity_id),
  CONSTRAINT fk_activity_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(100) PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
