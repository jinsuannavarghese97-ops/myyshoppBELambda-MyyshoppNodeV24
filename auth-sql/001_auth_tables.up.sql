-- NOT YET RUN. Before running: check the type of sec_user.id (user_id below assumes it fits BIGINT)
-- and the MySQL version. All times are stored and compared in UTC.
CREATE TABLE auth_refresh_session (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  token_hash        CHAR(64)    NOT NULL,
  family_id         CHAR(36)    NOT NULL,
  user_id           BIGINT      NOT NULL,
  role              VARCHAR(64) NOT NULL,
  role_verified     TINYINT     NOT NULL,
  site_id           BIGINT      NULL,
  client_type       VARCHAR(16) NOT NULL,
  created_at        DATETIME    NOT NULL,
  expires_at        DATETIME    NOT NULL,
  family_expires_at DATETIME    NOT NULL,
  rotated_at        DATETIME    NULL,
  replaced_by_id    BIGINT UNSIGNED NULL,
  revoked_at        DATETIME    NULL,
  revoke_reason     VARCHAR(32) NULL,
  UNIQUE KEY uq_auth_refresh_hash (token_hash),
  KEY ix_auth_refresh_family (family_id),
  KEY ix_auth_refresh_user (user_id, revoked_at),
  KEY ix_auth_refresh_expiry (family_expires_at)
) ENGINE=InnoDB;

CREATE TABLE auth_login_code (
  code_hash     CHAR(64)    NOT NULL PRIMARY KEY,
  user_id       BIGINT      NOT NULL,
  role          VARCHAR(64) NOT NULL,
  role_verified TINYINT     NOT NULL,
  site_id       BIGINT      NULL,
  client_type   VARCHAR(16) NOT NULL,
  expires_at    DATETIME    NOT NULL,
  used_at       DATETIME    NULL,
  KEY ix_auth_login_code_user (user_id),
  KEY ix_auth_login_code_expiry (expires_at)
) ENGINE=InnoDB;
