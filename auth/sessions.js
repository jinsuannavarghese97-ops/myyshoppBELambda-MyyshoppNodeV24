'use strict';
// Login codes and rotating refresh sessions. Only SHA-256 hashes of codes and refresh tokens are stored.
// All time comparisons happen in SQL with UTC_TIMESTAMP(), so server/driver time zones do not matter.
// Every value passed to SQL is a primitive that this module has checked.
const { SETTINGS, getKeys } = require('./config');
const { randomToken, sha256, newFamilyId, signAccessToken } = require('./tokens');
const log = require('./logger');
const { maybeCleanup } = require('./production');

const ROLE_PATTERN = /^ROLE_[A-Z0-9_]{1,50}$/;

// Accepts 12 or "12". Rejects arrays, objects, "12abc", 0, negatives ...
function toId(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const text = String(value);
    return /^[1-9][0-9]{0,18}$/.test(text) ? text : null;
}

const isToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(value);

async function userHasRole(query, userId, role) {
    const rows = await query(
        'SELECT 1 AS ok FROM sec_user AS u INNER JOIN sec_user_sec_role AS ur ON ur.sec_user_id = u.id ' +
        'INNER JOIN sec_role AS r ON r.id = ur.sec_role_id WHERE u.id = ? AND r.authority = ? AND u.enabled IS TRUE LIMIT 1',
        [userId, role]);
    return rows.length > 0;
}

async function findEnabledUser(query, userId) {
    const rows = await query('SELECT email_id AS emailId, mobile_number AS mobileNumber FROM sec_user WHERE id = ? AND enabled IS TRUE', [userId]);
    return rows[0] || null;
}

// Turns "the login handler says this user logged in" into an identity that may receive a token.
//   loginName     the account name the password was checked against; the user's e-mail MUST match it.
//   loginMobile   for OTP logins: the verified mobile number; the user's mobile number MUST match it.
//                 (One sellerAppLogin branch returns the seller's id instead of the caller's own id.)
//   allowedRoles  when given, the user must really hold one of them in the database.
async function buildIdentity(db, input) {
    const userId = toId(input.userId);
    if (!userId) return { ok: false, reason: 'no_user_id' };
    const user = await findEnabledUser(db.query, userId);
    if (!user) return { ok: false, reason: 'user_not_enabled' };
    const normalise = (v) => String(v || '').trim().toLowerCase();
    const byMobile = input.loginMobile !== undefined && input.loginMobile !== null;
    const expected = normalise(byMobile ? input.loginMobile : input.loginName);
    if (!expected || normalise(byMobile ? user.mobileNumber : user.emailId) !== expected) {
        return { ok: false, reason: 'user_does_not_match_login' };
    }
    let role = ROLE_PATTERN.test(input.role || '') ? input.role : null;
    let roleVerified = false;
    if (input.allowedRoles) {
        const candidates = role ? [role].filter((r) => input.allowedRoles.indexOf(r) !== -1) : input.allowedRoles;
        role = null;
        for (const candidate of candidates) {
            if (await userHasRole(db.query, userId, candidate)) { role = candidate; roleVerified = true; break; }
        }
    } else if (role) {
        // Some legacy login branches derive the role without a sec_user_sec_role row. Remember whether a row
        // exists now, and require it again at refresh time only if it did.
        roleVerified = await userHasRole(db.query, userId, role);
    }
    if (!role) return { ok: false, reason: 'no_role' };
    return { ok: true, identity: { userId: userId, role: role, roleVerified: roleVerified, siteId: toId(input.siteId), clientType: input.clientType } };
}

async function createLoginCode(db, identity) {
    await maybeCleanup(db);
    const code = randomToken();
    await db.query(
        'INSERT INTO auth_login_code (code_hash, user_id, role, role_verified, site_id, client_type, expires_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() + INTERVAL ? SECOND)',
        [sha256(code), identity.userId, identity.role, identity.roleVerified ? 1 : 0, identity.siteId, identity.clientType, SETTINGS.loginCodeTtlSec]);
    return code;
}

async function insertFirstSession(query, identity) {
    const refreshToken = randomToken();
    const familyId = newFamilyId();
    await query(
        'INSERT INTO auth_refresh_session (token_hash, family_id, user_id, role, role_verified, site_id, client_type, created_at, expires_at, family_expires_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL ? SECOND, UTC_TIMESTAMP() + INTERVAL ? SECOND)',
        [sha256(refreshToken), familyId, identity.userId, identity.role, identity.roleVerified ? 1 : 0, identity.siteId,
            identity.clientType, SETTINGS.refreshTtlSec, SETTINGS.familyTtlSec]);
    return { refreshToken: refreshToken, familyId: familyId };
}

// The successor keeps the family and its absolute expiry; it never outlives the family.
async function insertSuccessor(query, previousId) {
    const refreshToken = randomToken();
    const result = await query(
        'INSERT INTO auth_refresh_session (token_hash, family_id, user_id, role, role_verified, site_id, client_type, created_at, expires_at, family_expires_at) ' +
        'SELECT ?, family_id, user_id, role, role_verified, site_id, client_type, UTC_TIMESTAMP(), ' +
        'LEAST(UTC_TIMESTAMP() + INTERVAL ? SECOND, family_expires_at), family_expires_at FROM auth_refresh_session WHERE id = ?',
        [sha256(refreshToken), SETTINGS.refreshTtlSec, previousId]);
    return { refreshToken: refreshToken, id: result.insertId };
}

const revokeFamily = (query, familyId, reason) => query(
    'UPDATE auth_refresh_session SET revoked_at = UTC_TIMESTAMP(), revoke_reason = ? WHERE family_id = ? AND revoked_at IS NULL',
    [reason, familyId]);

async function tokensFor(row, refreshToken) {
    const identity = { userId: String(row.userId), role: row.role, siteId: row.siteId, clientType: row.clientType };
    return {
        accessToken: await signAccessToken(identity, row.familyId),
        refreshToken: refreshToken,
        expiresIn: SETTINGS.accessTtlSec,
        userId: identity.userId,
        role: identity.role
    };
}

// Direct session for the mobile login routes.
async function createSession(db, identity) {
    await maybeCleanup(db);
    const session = await insertFirstSession(db.query, identity);
    log.info('token_issued', { userId: identity.userId, role: identity.role, clientType: identity.clientType, sessionId: session.familyId });
    return tokensFor(Object.assign({ familyId: session.familyId }, identity), session.refreshToken);
}

// Single use: the UPDATE succeeds for exactly one caller.
async function exchangeLoginCode(db, code) {
    if (!isToken(code)) return { ok: false };
    return db.transaction(async function (query) {
        const hash = sha256(code);
        const claimed = await query(
            'UPDATE auth_login_code SET used_at = UTC_TIMESTAMP() WHERE code_hash = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()', [hash]);
        if (claimed.affectedRows !== 1) return { ok: false };
        const rows = await query(
            'SELECT user_id AS userId, role, role_verified AS roleVerified, site_id AS siteId, client_type AS clientType FROM auth_login_code WHERE code_hash = ?', [hash]);
        const row = rows[0];
        if (!row || !(await findEnabledUser(query, row.userId))) return { ok: false };
        const identity = { userId: String(row.userId), role: row.role, roleVerified: !!Number(row.roleVerified), siteId: row.siteId, clientType: row.clientType };
        const session = await insertFirstSession(query, identity);
        const tokens = await tokensFor(Object.assign({ familyId: session.familyId }, identity), session.refreshToken);
        log.info('token_issued', { userId: identity.userId, role: identity.role, clientType: identity.clientType, sessionId: session.familyId });
        return Object.assign({ ok: true }, tokens);
    });
}

// Rotates on every use. A failed result is RETURNED (not thrown) so that family revocation is committed.
async function rotate(db, refreshToken, clientType) {
    if (!isToken(refreshToken)) return { ok: false, reason: 'malformed' };
    await getKeys(); // fail BEFORE the old token is used up if a new access token could not be signed
    const outcome = await db.transaction(async function (query) {
        const rows = await query(
            'SELECT id, family_id AS familyId, user_id AS userId, role, role_verified AS roleVerified, site_id AS siteId, ' +
            'client_type AS clientType, replaced_by_id AS replacedById, (revoked_at IS NOT NULL) AS isRevoked, ' +
            '(rotated_at IS NOT NULL) AS isRotated, TIMESTAMPDIFF(SECOND, rotated_at, UTC_TIMESTAMP()) AS rotatedAge, ' +
            '(expires_at <= UTC_TIMESTAMP() OR family_expires_at <= UTC_TIMESTAMP()) AS isExpired ' +
            'FROM auth_refresh_session WHERE token_hash = ? FOR UPDATE', [sha256(refreshToken)]);
        const row = rows[0];
        if (!row) return { ok: false, reason: 'unknown' };
        if (row.clientType !== clientType) return { ok: false, reason: 'wrong_client' };
        if (Number(row.isRevoked)) return { ok: false, reason: 'revoked' };
        if (Number(row.isExpired)) return { ok: false, reason: 'expired' };

        let replaceUnused = null;
        if (Number(row.isRotated)) {
            // Grace rule: the immediately previous token, within a few seconds, while its successor is still
            // unused (lost response or two tabs). Anything else is reuse and ends the whole family.
            if (Number(row.rotatedAge) <= SETTINGS.rotationGraceSec && row.replacedById) {
                const next = await query(
                    'SELECT id, (rotated_at IS NULL AND revoked_at IS NULL) AS isUnused FROM auth_refresh_session WHERE id = ? FOR UPDATE', [row.replacedById]);
                if (next[0] && Number(next[0].isUnused)) replaceUnused = next[0].id;
            }
            if (!replaceUnused) {
                await revokeFamily(query, row.familyId, 'reuse');
                return { ok: false, reason: 'reuse', row: row };
            }
        }

        const enabled = await findEnabledUser(query, row.userId);
        if (!enabled || (Number(row.roleVerified) && !(await userHasRole(query, row.userId, row.role)))) {
            await revokeFamily(query, row.familyId, 'user_disabled');
            return { ok: false, reason: 'user_disabled', row: row };
        }

        if (replaceUnused) {
            await query('UPDATE auth_refresh_session SET revoked_at = UTC_TIMESTAMP(), revoke_reason = ? WHERE id = ?', ['superseded', replaceUnused]);
        }
        const successor = await insertSuccessor(query, row.id);
        // COALESCE keeps the first rotation time, so repeated retries cannot extend the grace window.
        await query('UPDATE auth_refresh_session SET rotated_at = COALESCE(rotated_at, UTC_TIMESTAMP()), replaced_by_id = ? WHERE id = ?', [successor.id, row.id]);
        return { ok: true, row: row, refreshToken: successor.refreshToken };
    });

    if (!outcome.ok) {
        const event = outcome.reason === 'reuse' ? 'refresh_reuse_detected' : 'refresh_failed';
        log.warn(event, { reason: outcome.reason, sessionId: outcome.row && outcome.row.familyId, userId: outcome.row && String(outcome.row.userId) });
        return { ok: false, reason: outcome.reason };
    }
    log.info('refresh_ok', { userId: String(outcome.row.userId), sessionId: outcome.row.familyId });
    return Object.assign({ ok: true }, await tokensFor(outcome.row, outcome.refreshToken));
}

// Safe to call repeatedly. clientType stops a mobile-style call from ending a web session and vice versa.
async function revokeByToken(db, refreshToken, clientType, reason) {
    if (!isToken(refreshToken)) return;
    const rows = await db.query('SELECT family_id AS familyId, client_type AS clientType FROM auth_refresh_session WHERE token_hash = ?', [sha256(refreshToken)]);
    if (!rows[0] || rows[0].clientType !== clientType) return;
    await revokeFamily(db.query, rows[0].familyId, reason);
    log.info('session_revoked', { reason: reason, sessionId: rows[0].familyId });
}

// After a password change. Access tokens already issued stay valid until they expire (max 15 minutes).
async function revokeAllForUser(db, userIdValue, reason) {
    const userId = toId(userIdValue);
    if (!userId) return;
    await db.query('UPDATE auth_refresh_session SET revoked_at = UTC_TIMESTAMP(), revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL', [reason, userId]);
    await db.query('UPDATE auth_login_code SET used_at = UTC_TIMESTAMP() WHERE user_id = ? AND used_at IS NULL', [userId]);
    log.info('session_revoked', { reason: reason, userId: userId });
}

module.exports = { toId, buildIdentity, createLoginCode, createSession, exchangeLoginCode, rotate, revokeByToken, revokeAllForUser };
