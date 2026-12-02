-- Rollback. JWT cannot be switched off: deploy code that does not need these tables first. Deletes every session.
DROP TABLE IF EXISTS auth_login_code;
DROP TABLE IF EXISTS auth_refresh_session;
