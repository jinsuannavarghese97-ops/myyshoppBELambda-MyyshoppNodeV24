'use strict';
// Fixes for the login security findings (F1-F8). These are ALWAYS on and need the
// tables in auth-sql/002_security_tables.up.sql. If the database check cannot be made, the answer is "no".
const crypto = require('crypto');
const { wrap } = require('./db');
const { randomToken, sha256 } = require('./tokens');
const log = require('./logger');
const { maybeCleanup } = require('./production');

const LIMITS = Object.freeze({
    otpTtlSec: 10 * 60,
    otpMaxAttempts: 5,
    otpMaxSends: 5,
    otpSendWindowSec: 15 * 60,
    passwordMaxAttempts: 5,
    passwordWindowSec: 15 * 60,
    resetProofTtlSec: 10 * 60,
    mobileProofTtlSec: 10 * 60,
    redirectCodeTtlSec: 5 * 60
});

const asText = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
const mobileKey = (value) => (/^\+?[0-9]{5,15}$/.test(asText(value)) ? asText(value) : null);

// Whole non-negative numbers only; anything else becomes "0". Used where old code builds SQL as text.
const safeInt = (value) => (/^[0-9]{1,18}$/.test(asText(value)) ? asText(value) : '0');

// 6 digits from a cryptographic generator (the old code used Math.random).
const newOtp = () => crypto.randomInt(100000, 1000000);

function guarded(name, fallback, work) {
    return Promise.resolve().then(work).catch(function (error) {
        log.error('security_check_failed', { operation: name, error: error.message });
        return fallback;
    });
}

// ----- OTP: expiry, attempt limit, single use, send limit -----

// Call after the OTP has been stored and BEFORE it is sent. false = do not send.
function registerOtp(pool, mobileValue, otp) {
    return guarded('register_otp', false, async function () {
        const mobile = mobileKey(mobileValue);
        if (!mobile || !asText(otp)) return false;
        await maybeCleanup(wrap(pool)); // also runs when JWT is off
        return wrap(pool).transaction(async function (query) {
            // Creates the row if missing without changing an existing one, so the lock below always finds it.
            await query(
                'INSERT INTO auth_otp_guard (mobile_number, otp_hash, expires_at, attempts, send_count, window_started_at) ' +
                "VALUES (?, '', UTC_TIMESTAMP(), 0, 0, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE mobile_number = mobile_number", [mobile]);
            const rows = await query(
                'SELECT send_count AS sendCount, (window_started_at <= UTC_TIMESTAMP() - INTERVAL ? SECOND) AS windowOver ' +
                'FROM auth_otp_guard WHERE mobile_number = ? FOR UPDATE', [LIMITS.otpSendWindowSec, mobile]);
            const windowOver = !!Number(rows[0].windowOver);
            if (!windowOver && Number(rows[0].sendCount) >= LIMITS.otpMaxSends) {
                log.warn('otp_send_limit', { operation: 'register_otp' });
                return false;
            }
            await query(
                'UPDATE auth_otp_guard SET otp_hash = ?, expires_at = UTC_TIMESTAMP() + INTERVAL ? SECOND, attempts = 0, used_at = NULL, ' +
                'send_count = ?, window_started_at = IF(?, UTC_TIMESTAMP(), window_started_at) WHERE mobile_number = ?',
                [sha256(asText(otp)), LIMITS.otpTtlSec, windowOver ? 1 : Number(rows[0].sendCount) + 1, windowOver ? 1 : 0, mobile]);
            return true;
        });
    });
}

// Counts the attempt first, then compares, then marks the OTP used. true at most once per OTP.
function checkOtp(pool, mobileValue, otp) {
    return guarded('check_otp', false, async function () {
        const mobile = mobileKey(mobileValue);
        if (!mobile || !asText(otp)) return false;
        const db = wrap(pool);
        const counted = await db.query(
            'UPDATE auth_otp_guard SET attempts = attempts + 1 WHERE mobile_number = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP() AND attempts < ?',
            [mobile, LIMITS.otpMaxAttempts]);
        if (counted.affectedRows !== 1) return false;
        const used = await db.query(
            'UPDATE auth_otp_guard SET used_at = UTC_TIMESTAMP() WHERE mobile_number = ? AND otp_hash = ? AND used_at IS NULL',
            [mobile, sha256(asText(otp))]);
        return used.affectedRows === 1;
    });
}

// Wraps smsSettings / smsCommon so that no OTP is sent unless it was registered with limits.
function guardSms(sender, method) {
    return {
        [method]: function (client, jsonObj, event) {
            const args = arguments;
            const callback = args[args.length - 1];
            registerOtp(client, event.mobileNumber, event.randomInt).then(function (allowed) {
                if (!allowed) return callback({ success: '0', errorMessage: 'Unable to send OTP. Please try again after some time.', successMessage: '' });
                return sender[method].apply(sender, args);
            });
        }
    };
}

// ----- single-use proofs and codes (password reset, verified mobile, admin redirect) -----

function issueProof(pool, kind, subject, ttlSec) {
    return guarded('issue_proof', null, async function () {
        const token = randomToken();
        await wrap(pool).query(
            'INSERT INTO auth_one_time (token_hash, kind, subject, expires_at) VALUES (?, ?, ?, UTC_TIMESTAMP() + INTERVAL ? SECOND)',
            [sha256(token), kind, String(subject), ttlSec]);
        return token;
    });
}

const isToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(value);

// true only once, and only for the same kind AND subject it was issued for.
function consumeProof(pool, kind, token, subject) {
    return guarded('consume_proof', false, async function () {
        if (!isToken(token) || !asText(subject)) return false;
        const result = await wrap(pool).query(
            'UPDATE auth_one_time SET used_at = UTC_TIMESTAMP() WHERE token_hash = ? AND kind = ? AND subject = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()',
            [sha256(token), kind, asText(subject)]);
        return result.affectedRows === 1;
    });
}

// Uses up a code and returns its subject, or null.
function consumeCode(pool, kind, code) {
    return guarded('consume_code', null, async function () {
        if (!isToken(code)) return null;
        const db = wrap(pool);
        const claimed = await db.query(
            'UPDATE auth_one_time SET used_at = UTC_TIMESTAMP() WHERE token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()',
            [sha256(code), kind]);
        if (claimed.affectedRows !== 1) return null;
        const rows = await db.query('SELECT subject FROM auth_one_time WHERE token_hash = ?', [sha256(code)]);
        return rows[0] ? rows[0].subject : null;
    });
}

// F4: userlogin returns subDomainUrl = <admin site URL>; this appends a single-use code. If a code cannot
// be created, the link is removed rather than returned in a reusable form.
function addRedirectCode(pool, payload, siteId) {
    const user = payload && payload.result && payload.result.userData && payload.result.userData[0];
    if (!user || user.subDomainUrl === undefined) return Promise.resolve(payload);
    return issueProof(pool, 'admin_redirect', safeInt(user.userId) + '-' + safeInt(siteId), LIMITS.redirectCodeTtlSec).then(function (code) {
        if (code) user.subDomainUrl = String(user.subDomainUrl) + code;
        else delete user.subDomainUrl;
        return payload;
    });
}

// ----- password guessing limit -----

function allowAttempt(pool, key) {
    return guarded('allow_attempt', false, async function () {
        const db = wrap(pool);
        await db.query(
            'INSERT INTO auth_attempt (attempt_key, attempts, window_started_at) VALUES (?, 1, UTC_TIMESTAMP()) ' +
            // "attempts" is assigned first: it must read the old window start.
            'ON DUPLICATE KEY UPDATE attempts = IF(window_started_at <= UTC_TIMESTAMP() - INTERVAL ? SECOND, 1, attempts + 1), ' +
            'window_started_at = IF(attempts = 1, UTC_TIMESTAMP(), window_started_at)',
            [key, LIMITS.passwordWindowSec]);
        const rows = await db.query('SELECT attempts FROM auth_attempt WHERE attempt_key = ?', [key]);
        return !!rows[0] && Number(rows[0].attempts) <= LIMITS.passwordMaxAttempts;
    });
}

function clearAttempts(pool, key) {
    return guarded('clear_attempts', false, async function () {
        await wrap(pool).query('DELETE FROM auth_attempt WHERE attempt_key = ?', [key]);
        return true;
    });
}

module.exports = {
    LIMITS, safeInt, mobileKey, newOtp, registerOtp, checkOtp, guardSms,
    issueProof, consumeProof, consumeCode, addRedirectCode, allowAttempt, clearAttempts
};
