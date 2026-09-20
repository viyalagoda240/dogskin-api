-- =====================================================================
--  Dog Skin Disease Detection System — MySQL 8 schema
--  Mobile app (owners) + Web portal (vets, admins) + REST API
-- =====================================================================
CREATE DATABASE IF NOT EXISTS dogskin
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE dogskin;

-- ---------------------------------------------------------------------
-- 1. USERS & AUTH
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  role              ENUM('owner','vet','admin') NOT NULL DEFAULT 'owner',
  full_name         VARCHAR(120) NOT NULL,
  email             VARCHAR(190) NOT NULL UNIQUE,
  password_hash     VARCHAR(255) NOT NULL,              -- bcrypt / argon2, never plain text
  phone             VARCHAR(30) NULL,
  avatar_url        VARCHAR(500) NULL,
  email_verified_at DATETIME NULL,                      -- NULL = not verified yet
  status            ENUM('active','suspended','deleted') NOT NULL DEFAULT 'active',
  last_login_at     DATETIME NULL,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_users_role_status (role, status)
) ENGINE=InnoDB;

-- One-time codes: email verification (6-digit OTP) and password reset
CREATE TABLE auth_codes (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  purpose     ENUM('verify_email','reset_password') NOT NULL,
  code_hash   VARCHAR(255) NOT NULL,                    -- store a hash of the code, not the code
  attempts    TINYINT UNSIGNED NOT NULL DEFAULT 0,      -- lock after e.g. 5 wrong tries
  expires_at  DATETIME NOT NULL,                        -- e.g. 10 minutes
  used_at     DATETIME NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_auth_codes_user (user_id, purpose)
) ENGINE=InnoDB;

-- Refresh tokens for staying logged in (JWT access token + refresh token)
CREATE TABLE refresh_tokens (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  token_hash  VARCHAR(255) NOT NULL,
  device_info VARCHAR(255) NULL,
  expires_at  DATETIME NOT NULL,
  revoked_at  DATETIME NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_refresh_user (user_id)
) ENGINE=InnoDB;

-- Extra details for vets (admin must approve before they can review)
CREATE TABLE vet_profiles (
  user_id         BIGINT UNSIGNED PRIMARY KEY,
  license_no      VARCHAR(60) NOT NULL UNIQUE,
  clinic_name     VARCHAR(150) NULL,
  clinic_address  VARCHAR(255) NULL,
  clinic_phone    VARCHAR(30) NULL,
  specialization  VARCHAR(120) NULL,
  bio             TEXT NULL,
  show_contact    BOOLEAN NOT NULL DEFAULT TRUE,        -- let owners see phone/clinic to contact directly
  is_approved     BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by     BIGINT UNSIGNED NULL,
  approved_at     DATETIME NULL,
  FOREIGN KEY (user_id)     REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 2. DOG PROFILES
-- ---------------------------------------------------------------------
CREATE TABLE dogs (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_id       BIGINT UNSIGNED NOT NULL,
  name           VARCHAR(80) NOT NULL,
  breed          VARCHAR(80) NULL,
  sex            ENUM('male','female','unknown') NOT NULL DEFAULT 'unknown',
  is_neutered    BOOLEAN NULL,
  date_of_birth  DATE NULL,
  weight_kg      DECIMAL(5,2) NULL,
  coat_color     VARCHAR(60) NULL,
  photo_url      VARCHAR(500) NULL,
  notes          TEXT NULL,                            -- allergies, past treatment, etc.
  deleted_at     DATETIME NULL,                        -- soft delete: history is kept for vets
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_dogs_owner (owner_id, deleted_at)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 3. DISEASES, MODEL VERSIONS, ADMIN-MANAGED INSTRUCTIONS
-- ---------------------------------------------------------------------
CREATE TABLE diseases (
  id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code           VARCHAR(40) NOT NULL UNIQUE,          -- must match model labels.txt
  display_name   VARCHAR(100) NOT NULL,
  description    TEXT NULL,
  is_contagious  BOOLEAN NOT NULL DEFAULT FALSE,       -- to other dogs
  is_zoonotic    BOOLEAN NOT NULL DEFAULT FALSE,       -- can spread to people
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE model_versions (
  id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  version      VARCHAR(40) NOT NULL UNIQUE,            -- e.g. 'effb0-v2-2026-09'
  backbone     VARCHAR(60) NULL,
  classes      JSON NOT NULL,                          -- ["bacterial_dermatosis", ...]
  metrics      JSON NULL,                              -- {"test_macro_f1": 0.8, ...}
  confidence_threshold DECIMAL(4,3) NOT NULL DEFAULT 0.600,
  is_active    BOOLEAN NOT NULL DEFAULT FALSE,
  released_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- Care instructions shown to owners. Written/approved by vets, managed by admin.
CREATE TABLE instructions (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  disease_id      INT UNSIGNED NOT NULL,
  severity_level  ENUM('mild','moderate','severe') NULL,  -- NULL = applies to every level
  category        ENUM('first_aid','hygiene','home_care','medication','prevention','when_to_see_vet') NOT NULL,
  title           VARCHAR(150) NOT NULL,
  content         TEXT NOT NULL,
  requires_vet_confirmation BOOLEAN NOT NULL DEFAULT FALSE, -- TRUE = hidden until a vet confirms the diagnosis
  sort_order      INT NOT NULL DEFAULT 0,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_by      BIGINT UNSIGNED NULL,
  updated_by      BIGINT UNSIGNED NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (disease_id) REFERENCES diseases(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  INDEX idx_instr_lookup (disease_id, is_active, severity_level)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 4. SCANS (one diagnosis request) + IMAGES
-- ---------------------------------------------------------------------
CREATE TABLE scans (
  id                    BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id               BIGINT UNSIGNED NOT NULL,
  dog_id                BIGINT UNSIGNED NULL,          -- NULL = quick scan without a dog profile
  model_version_id      INT UNSIGNED NULL,
  predicted_disease_id  INT UNSIGNED NULL,
  confidence            DECIMAL(5,4) NULL,             -- 0.6100 = 61%
  top_predictions       JSON NULL,                     -- [{"code":"dermatitis","p":0.61}, ...]
  is_uncertain          BOOLEAN NOT NULL DEFAULT FALSE,-- confidence below model threshold
  affected_area_percent DECIMAL(5,2) NULL,             -- spread estimate, 0-100
  severity_level        ENUM('mild','moderate','severe') NULL,
  severity_source       ENUM('model_estimate','owner','vet') NULL,
  body_area             VARCHAR(80) NULL,              -- e.g. 'left ear', 'back'
  owner_notes           TEXT NULL,                     -- itching? how long? etc.
  vet_review_requested  BOOLEAN NOT NULL DEFAULT TRUE,
  status                ENUM('pending_review','in_review','confirmed','corrected',
                             'more_images_requested','closed') NOT NULL DEFAULT 'pending_review',
  assigned_vet_id       BIGINT UNSIGNED NULL,          -- vet who claimed it (avoids double review)
  assigned_at           DATETIME NULL,
  final_disease_id      INT UNSIGNED NULL,             -- vet-confirmed/corrected disease
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id)              REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (dog_id)               REFERENCES dogs(id) ON DELETE SET NULL,
  FOREIGN KEY (model_version_id)     REFERENCES model_versions(id) ON DELETE SET NULL,
  FOREIGN KEY (predicted_disease_id) REFERENCES diseases(id) ON DELETE SET NULL,
  FOREIGN KEY (final_disease_id)     REFERENCES diseases(id) ON DELETE SET NULL,
  FOREIGN KEY (assigned_vet_id)      REFERENCES users(id) ON DELETE SET NULL,
  INDEX idx_scans_queue (status, created_at),           -- vet queue
  INDEX idx_scans_dog_history (dog_id, created_at),     -- dog timeline
  INDEX idx_scans_user (user_id, created_at),
  CONSTRAINT chk_area CHECK (affected_area_percent IS NULL OR affected_area_percent BETWEEN 0 AND 100)
) ENGINE=InnoDB;

CREATE TABLE scan_images (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  scan_id           BIGINT UNSIGNED NOT NULL,
  image_url         VARCHAR(500) NOT NULL,
  is_primary        BOOLEAN NOT NULL DEFAULT FALSE,
  image_request_id  BIGINT UNSIGNED NULL,              -- set when uploaded because a vet asked
  uploaded_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (scan_id) REFERENCES scans(id) ON DELETE CASCADE,
  INDEX idx_scan_images_scan (scan_id)
) ENGINE=InnoDB;

-- Exact instructions the owner saw (snapshot — admin may edit the master copy later)
CREATE TABLE scan_instructions (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  scan_id           BIGINT UNSIGNED NOT NULL,
  instruction_id    BIGINT UNSIGNED NULL,
  source            ENUM('app','vet') NOT NULL DEFAULT 'app',
  title_snapshot    VARCHAR(150) NOT NULL,
  content_snapshot  TEXT NOT NULL,
  is_withdrawn      BOOLEAN NOT NULL DEFAULT FALSE,    -- vet marked the app instruction as wrong
  shown_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (scan_id)        REFERENCES scans(id) ON DELETE CASCADE,
  FOREIGN KEY (instruction_id) REFERENCES instructions(id) ON DELETE SET NULL,
  INDEX idx_scan_instr_scan (scan_id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 5. VET REVIEW WORKFLOW
-- ---------------------------------------------------------------------
CREATE TABLE vet_reviews (
  id                     BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  scan_id                BIGINT UNSIGNED NOT NULL,
  vet_id                 BIGINT UNSIGNED NOT NULL,
  decision               ENUM('confirmed','corrected','more_images_requested','visit_clinic') NOT NULL,
  corrected_disease_id   INT UNSIGNED NULL,
  affected_area_percent  DECIMAL(5,2) NULL,
  severity_level         ENUM('mild','moderate','severe') NULL,
  urgency                ENUM('routine','soon','urgent') NOT NULL DEFAULT 'routine',
  opinion                TEXT NOT NULL,                -- vet's written opinion for the owner
  custom_instructions    TEXT NULL,                    -- replaces/extends app instructions
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (scan_id)              REFERENCES scans(id) ON DELETE CASCADE,
  FOREIGN KEY (vet_id)               REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (corrected_disease_id) REFERENCES diseases(id) ON DELETE SET NULL,
  INDEX idx_reviews_scan (scan_id, created_at),
  INDEX idx_reviews_vet (vet_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE image_requests (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  review_id     BIGINT UNSIGNED NOT NULL,
  scan_id       BIGINT UNSIGNED NOT NULL,
  message       VARCHAR(500) NOT NULL,                 -- e.g. "close-up of the ear, in daylight"
  status        ENUM('open','fulfilled','cancelled') NOT NULL DEFAULT 'open',
  fulfilled_at  DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (review_id) REFERENCES vet_reviews(id) ON DELETE CASCADE,
  FOREIGN KEY (scan_id)   REFERENCES scans(id) ON DELETE CASCADE,
  INDEX idx_img_req_scan (scan_id, status)
) ENGINE=InnoDB;

ALTER TABLE scan_images
  ADD CONSTRAINT fk_scan_images_request
  FOREIGN KEY (image_request_id) REFERENCES image_requests(id) ON DELETE SET NULL;

-- Owner <-> vet message thread about one scan ("contact the vet")
CREATE TABLE messages (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  scan_id     BIGINT UNSIGNED NOT NULL,
  sender_id   BIGINT UNSIGNED NOT NULL,
  body        TEXT NOT NULL,
  read_at     DATETIME NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (scan_id)   REFERENCES scans(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_messages_scan (scan_id, created_at)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 6. NOTIFICATIONS, APP PAGES, AUDIT LOG
-- ---------------------------------------------------------------------
CREATE TABLE notifications (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  type        ENUM('review_done','images_requested','new_message','scan_to_review','account') NOT NULL,
  title       VARCHAR(150) NOT NULL,
  body        VARCHAR(500) NULL,
  data        JSON NULL,                               -- e.g. {"scan_id": 12}
  read_at     DATETIME NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_notif_user (user_id, read_at)
) ENGINE=InnoDB;

-- About / privacy / terms pages, editable by admin
CREATE TABLE app_pages (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  slug        VARCHAR(40) NOT NULL UNIQUE,             -- 'about', 'privacy', 'terms', 'disclaimer'
  title       VARCHAR(120) NOT NULL,
  content     MEDIUMTEXT NOT NULL,
  updated_by  BIGINT UNSIGNED NULL,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE audit_logs (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  actor_id     BIGINT UNSIGNED NULL,
  action       VARCHAR(60) NOT NULL,                   -- 'user.suspend', 'instruction.update', ...
  entity_type  VARCHAR(40) NOT NULL,
  entity_id    BIGINT UNSIGNED NULL,
  details      JSON NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX idx_audit_entity (entity_type, entity_id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- 7. USEFUL VIEWS
-- ---------------------------------------------------------------------
-- Vet queue: oldest unreviewed first
CREATE VIEW v_vet_queue AS
SELECT s.id AS scan_id, s.created_at, s.status, s.confidence, s.is_uncertain,
       d.display_name AS predicted_disease, s.affected_area_percent,
       dg.name AS dog_name, dg.breed, u.full_name AS owner_name, s.assigned_vet_id
FROM scans s
JOIN users u          ON u.id = s.user_id
LEFT JOIN dogs dg     ON dg.id = s.dog_id
LEFT JOIN diseases d  ON d.id = s.predicted_disease_id
WHERE s.vet_review_requested = TRUE
  AND s.status IN ('pending_review','in_review','more_images_requested');

-- Dog health timeline (for the progress chart in the app)
CREATE VIEW v_dog_timeline AS
SELECT s.dog_id, s.id AS scan_id, s.created_at,
       COALESCE(fd.display_name, pd.display_name) AS disease,
       s.affected_area_percent, s.severity_level, s.status
FROM scans s
LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
LEFT JOIN diseases fd ON fd.id = s.final_disease_id
WHERE s.dog_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- 8. SEED DATA
-- ---------------------------------------------------------------------
INSERT INTO diseases (code, display_name, is_contagious, is_zoonotic) VALUES
  ('bacterial_dermatosis', 'Bacterial dermatosis',            FALSE, FALSE),
  ('demodicosis',          'Demodicosis (demodectic mange)',  FALSE, FALSE),
  ('dermatitis',           'Dermatitis',                      FALSE, FALSE),
  ('fungal_infection',     'Fungal infection',                FALSE, FALSE),
  ('healthy',              'Healthy skin',                    FALSE, FALSE),
  ('hypersensitivity',     'Hypersensitivity (allergy)',      FALSE, FALSE),
  ('ringworm',             'Ringworm (dermatophytosis)',      TRUE,  TRUE);

-- Generic, low-risk examples only. Real disease-specific content should be written or
-- approved by a veterinarian, then entered by the admin through the web portal.
INSERT INTO instructions (disease_id, category, title, content, sort_order)
SELECT id, 'when_to_see_vet', 'When to see a vet now',
       'Visit a vet promptly if the area is spreading fast, bleeding, very painful or smelly, or if your dog is lethargic or not eating.', 99
FROM diseases WHERE code <> 'healthy';

INSERT INTO instructions (disease_id, category, title, content, sort_order)
SELECT id, 'hygiene', 'Protect people and other pets',
       'Ringworm can spread to people and other animals. Wash your hands after touching your dog, and wash bedding and brushes.', 1
FROM diseases WHERE code = 'ringworm';

INSERT INTO app_pages (slug, title, content) VALUES
  ('about', 'About', 'Write the About page here (project, team, university, how the app works).'),
  ('disclaimer', 'Medical disclaimer',
   'This app gives an AI-based estimate. It is not a veterinary diagnosis. Always follow your veterinarian''s advice.');

-- Create the first admin with:  npm run create-admin -- "Your Name" you@email.com "StrongPassword1"
