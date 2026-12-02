-- NOT YET RUN. REQUIRED BEFORE THE NEW CODE IS DEPLOYED: without these tables OTP
-- sending and checking, password reset and change, delivery boy password change and the admin redirect fail.
CREATE TABLE auth_otp_guard (
  mobile_number     VARCHAR(20) NOT NULL PRIMARY KEY,
  otp_hash          CHAR(64)    NOT NULL,
  expires_at        DATETIME    NOT NULL,
  attempts          INT         NOT NULL,
  used_at           DATETIME    NULL,
  send_count        INT         NOT NULL,
  window_started_at DATETIME    NOT NULL
) ENGINE=InnoDB;

CREATE TABLE auth_one_time (
  token_hash  CHAR(64)     NOT NULL PRIMARY KEY,
  kind        VARCHAR(24)  NOT NULL,
  subject     VARCHAR(64)  NOT NULL,
  expires_at  DATETIME     NOT NULL,
  used_at     DATETIME     NULL,
  KEY ix_auth_one_time_expiry (expires_at)
) ENGINE=InnoDB;

CREATE TABLE auth_attempt (
  attempt_key       VARCHAR(64) NOT NULL PRIMARY KEY,
  attempts          INT         NOT NULL,
  window_started_at DATETIME    NOT NULL
) ENGINE=InnoDB;
