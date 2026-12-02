-- Rollback. Deploy the previous code first: the new code needs these tables.
DROP TABLE IF EXISTS auth_attempt;
DROP TABLE IF EXISTS auth_one_time;
DROP TABLE IF EXISTS auth_otp_guard;
