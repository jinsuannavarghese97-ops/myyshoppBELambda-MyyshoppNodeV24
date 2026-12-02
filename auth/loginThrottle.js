'use strict';
// Limits password guessing per login name. Uses auth_attempt (auth-sql/002_security_tables.up.sql).
// Unlike the checks in security.js it fails OPEN: a database problem must not stop everyone logging in.
//   LOGIN_RATE_LIMIT = off  disables it.
// A per-account limit lets someone else use up an account's attempts. Per-IP limits belong in WAF.
const { wrap } = require('./db');
const { sha256 } = require('./tokens');
const log = require('./logger');

const MAX_ATTEMPTS = 10;
const WINDOW_SEC = 15 * 60;

const enabled = () => String(process.env.LOGIN_RATE_LIMIT || '').trim().toLowerCase() !== 'off';

function decodedToken(token) {
    if (typeof token !== 'string' || token.split('.').length !== 3) return {};
    try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')) || {}; } catch (e) { return {}; }
}

// null when the request names no account.
function keyFor(app, event) {
    const payload = decodedToken(event && event.token);
    const name = payload.username || payload.mobileNumber || (event && (event.username || event.mobileNumber));
    if (typeof name !== 'string' && typeof name !== 'number') return null;
    const normalised = String(name).trim().toLowerCase();
    return normalised ? 'login:' + sha256(app + ':' + normalised).slice(0, 48) : null;
}

// Counts this attempt. false = too many.
async function allow(pool, key) {
    if (!enabled() || !key) return true;
    try {
        const db = wrap(pool);
        await db.query(
            'INSERT INTO auth_attempt (attempt_key, attempts, window_started_at) VALUES (?, 1, UTC_TIMESTAMP()) ' +
            'ON DUPLICATE KEY UPDATE attempts = IF(window_started_at <= UTC_TIMESTAMP() - INTERVAL ? SECOND, 1, attempts + 1), ' +
            'window_started_at = IF(attempts = 1, UTC_TIMESTAMP(), window_started_at)',
            [key, WINDOW_SEC]);
        const rows = await db.query('SELECT attempts FROM auth_attempt WHERE attempt_key = ?', [key]);
        const ok = !rows[0] || Number(rows[0].attempts) <= MAX_ATTEMPTS;
        if (!ok) log.warn('login_limit', { operation: 'login' });
        return ok;
    } catch (error) {
        log.error('security_check_failed', { operation: 'login_limit', error: error.message });
        return true;
    }
}

// Call after a successful login.
async function clear(pool, key) {
    if (!enabled() || !key) return;
    try {
        await wrap(pool).query('DELETE FROM auth_attempt WHERE attempt_key = ?', [key]);
    } catch (error) {
        log.error('security_check_failed', { operation: 'login_limit_clear', error: error.message });
    }
}

// true only when the response actually names a user.
const isLoggedIn = (payload) => !!(payload && String(payload.success) === '1' &&
    /"userId"\s*:\s*"?[1-9]/.test(JSON.stringify(payload)));

const rejectionPayload = () => ({
    success: '0', result: [], successMessage: '',
    errorMessage: 'Too many login attempts. Please try again after 15 minutes.'
});

module.exports = { MAX_ATTEMPTS, keyFor, allow, clear, isLoggedIn, rejectionPayload };
