-- Run on a schedule (for example daily). Rows of a family are kept until the family expires,
-- so that reuse of an old refresh token can still be detected.
DELETE FROM auth_login_code WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY;
DELETE FROM auth_refresh_session WHERE family_expires_at < UTC_TIMESTAMP();

-- Security fix tables (002)
DELETE FROM auth_one_time WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY;
DELETE FROM auth_otp_guard WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY;
DELETE FROM auth_attempt WHERE window_started_at < UTC_TIMESTAMP() - INTERVAL 1 DAY;
