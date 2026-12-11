'use strict';
// The only things the existing index.js files call.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');
const guard = require('./guard');
const sessions = require('./sessions');
const ownership = require('./ownership');
const { reportSettingProblems } = require('./production');
const { verifyAccessToken } = require('./tokens');
const { wrap } = require('./db');
const log = require('./logger');
const redact = require('./redact');

const header = (headers, name) => (headers && headers[name]) || '';
const isBrowser = (headers) => !!(header(headers, 'origin') || header(headers, 'sec-fetch-site') || header(headers, 'cookie'));

async function authenticate(headers) {
    const match = /^Bearer +([^\s]+)$/i.exec(header(headers, 'authorization'));
    if (!match) return { code: 'TOKEN_MISSING' };
    const result = await verifyAccessToken(match[1]);
    return result.ok ? { identity: result.identity } : { code: result.code };
}

// Runs BEFORE any handler. Resolves null (continue) or { status, code } (reject).
// Every request is checked and every broken rule is blocked.
// It never adds anything to "event": the existing code logs the event and stores it in error_log.
async function authorize(request) {
    reportSettingProblems(request.app);
    const correlationId = crypto.randomUUID();
    const found = guard.lookup(request.app, request.functionName);
    const base = { app: request.app, operation: found.key, correlationId: correlationId };
    try {
        if (found.rule && guard.isOpen(found.rule)) return null;
        // A guest-safe request that names nobody needs no token, and must not depend on the signing key.
        // Only a VALID token with another role is refused (below).
        if (found.rule && found.rule.access === 'optional' && guard.evaluate(found.rule, null, request.event).allowed) {
            const sent = await authenticate(request.headers).catch(() => ({}));
            if (!sent.identity || guard.evaluate(found.rule, sent, request.event).allowed) return null;
        }
        const auth = found.rule ? await authenticate(request.headers) : null;
        let decision = guard.evaluate(found.rule, auth, request.event);
        // A rule that is not fully described never lets a request through.
        if (decision.allowed && !guard.isEnforceable(found.rule)) {
            decision = { allowed: false, status: 403, code: 'FORBIDDEN', reason: 'rule_incomplete' };
        }
        if (decision.allowed && found.rule && auth && auth.identity) {
            const db = wrap(request.pool);
            if (!(await ownership.isSessionActive(db, auth.identity))) {
                decision = { allowed: false, status: 401, code: 'TOKEN_INVALID', reason: 'session_ended' };
            } else if (decision.resources && !(await ownership.ownsAll(db, decision.resources, auth.identity.userId))) {
                decision = { allowed: false, status: 403, code: 'FORBIDDEN', reason: 'not_owner' };
            }
        }
        if (decision.allowed) return null;
        const details = Object.assign({ reason: decision.reason, code: decision.code, status: decision.status, userId: auth && auth.identity && auth.identity.userId }, base);
        log.warn('access_denied', details);
        return { status: decision.status, code: decision.code };
    } catch (error) {
        log.error('authorize_error', Object.assign({ error: error.message }, base));
        return { status: 503, code: 'AUTH_UNAVAILABLE' }; // a check that cannot be made never lets a request through
    }
}

// The user id from a VERIFIED access token with this role, or null. For handlers that need proof of identity.
async function tokenUser(headers, role, pool) {
    try {
        const auth = await authenticate(headers);
        if (!auth.identity || auth.identity.role !== role) return null;
        return (await ownership.isSessionActive(wrap(pool), auth.identity)) ? auth.identity.userId : null;
    } catch (error) {
        log.error('authorize_error', { error: error.message });
        return null;
    }
}

// Same shape as the existing failure responses, plus errorCode.
const rejectionPayload = (rejection) => ({
    success: '0',
    result: [],
    errorMessage: rejection.status === 403 ? 'Access denied' : rejection.status === 503 ? 'Something went wrong.' : 'Session expired. Please login again.',
    successMessage: '',
    errorCode: rejection.code
});

function requestTokenPayload(event) {
    const decoded = event && event.token ? jwt.decode(event.token) : null;
    return decoded || {};
}

// Which successful responses are logins that may receive a token. Each of these now verifies identity on the
// server (password, a limited single-use OTP, the site's own IDA service, or a single-use redirect code).
//   loginName / loginMobile: what was verified; the token's user must match it.
function loginFlow(app, route, sub, event, headers) {
    const web = (extra) => Object.assign({ kind: 'web' }, extra);
    if (app === 'my') {
        if (route === 'userlogin') {
            // isBackend is the admin app's login. It comes from the request, so the token depends only on the role the
            // handler read from the database, and only admin-app roles get one.
            if (event.isBackend) return web({ loginName: () => requestTokenPayload(event).username, onlyRoles: guard.ADMIN_APP_ROLES });
            return web({
                loginName: () => requestTokenPayload(event).username,
                siteId: event.siteId, siteRoles: ['ROLE_BUYER', 'ROLE_GROUP_CATEGORY_ADMIN']
            });
        }
        // OTP login. Sending an OTP returns no user, and only the "Login" type is a login.
        if (route === 'userverification' && sub === 'sms' && event.typeInSms === 'Login' && event.otpInSms && event.otpInSms !== 'null') {
            return web({ loginMobile: () => event.mobileNumberInSms, siteId: event.siteIdInSms, siteRoles: ['ROLE_BUYER'] });
        }
        if (route === 'userverification' && sub === 'idaLogin') {
            return web({ loginName: (user) => user.emailId, siteId: event.siteId, siteRoles: ['ROLE_BUYER'] });
        }
        if (route === 'usersignup' && sub === 'verifyOTP' && (event.type === 'Login' || event.type === 'SignUp')) {
            return web({ loginMobile: () => event.mobileNumber, defaultRole: 'ROLE_BUYER', siteId: event.siteId, siteRoles: ['ROLE_BUYER'] });
        }
        if (route === 'usersignup' && sub === 'signUp') {
            return web({ loginMobile: () => requestTokenPayload(event).mobileNumber, defaultRole: 'ROLE_BUYER', siteId: event.siteId, siteRoles: ['ROLE_BUYER'] });
        }
        if (route === 'adminsiteurldecryption') return web({ loginName: (user) => user.emailId });
    }
    const mobile = (app === 'my' && route === 'sellerapplogin') || (app === 'cart' && route === 'deliveryBoyLogin');
    // Mobile tokens need real request headers, and are never given to a browser.
    if (!mobile || !headers || isBrowser(headers)) return null;
    return {
        kind: 'mobile',
        loginName: () => requestTokenPayload(event).username,
        allowedRoles: app === 'my' ? ['ROLE_SELLER', 'ROLE_STORE'] : ['ROLE_DELIVERY_BOY'],
        // deliveryBoyLogin has already matched the delivery_boy record; its sec_role name is not hardcoded there.
        trustedRole: app === 'cart' ? 'ROLE_DELIVERY_BOY' : null
    };
}

async function issueForLogin(db, flow, event, payload) {
    const user = payload.result && payload.result.userData && payload.result.userData[0];
    if (!user || !sessions.toId(user.userId)) return null;
    if (flow.onlyRoles && flow.onlyRoles.indexOf(user.role) === -1) return null;
    const built = await sessions.buildIdentity(db, {
        userId: user.userId,
        loginName: flow.loginName ? flow.loginName(user) : undefined,
        loginMobile: flow.loginMobile ? String(flow.loginMobile() || '') : undefined,
        role: flow.trustedRole || user.role || user.userRole || flow.defaultRole,
        allowedRoles: flow.trustedRole ? null : flow.allowedRoles,
        // siteId is trusted only for roles whose login query filtered by it.
        siteId: flow.siteRoles && flow.siteRoles.indexOf(user.role || user.userRole || flow.defaultRole) !== -1 ? flow.siteId : null,
        clientType: flow.kind
    });
    if (!built.ok) {
        log.warn('token_not_issued', { reason: built.reason, operation: 'login', clientType: flow.kind });
        return null;
    }
    if (flow.kind === 'web') {
        return { code: await sessions.createLoginCode(db, built.identity), expiresIn: config.SETTINGS.loginCodeTtlSec };
    }
    const tokens = await sessions.createSession(db, built.identity);
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresIn: tokens.expiresIn };
}

function passwordChangeUser(app, route, sub, event) {
    const pick = (field) => (event.token ? requestTokenPayload(event)[field] : event[field]);
    if (app === 'my' && route === 'userverification') {
        if (sub === 'changePassword') return pick('userIdInChangePwrd');
        if (sub === 'resetPassword') return pick('userIdInResetPwrd');
    }
    if (app === 'cart' && route === 'deliveryBoyChangePassword') return event.userId;
    return null;
}

function withTimeout(promise, ms) {
    let timer;
    const limit = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('auth timeout')), ms); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Runs AFTER a handler, before its response is encrypted. Never rejects: an auth or database problem
// must not break login or a password change.
//   request = { app, functionName (original, before routing changes it), event, headers, pool }
async function afterRoute(request, payload) {
    try {
        if (!payload || String(payload.success) !== '1' || typeof request.functionName !== 'string') return payload;
        const parts = request.functionName.split('/');
        const route = request.app === 'my' ? parts[0].toLowerCase() : request.functionName;
        const sub = parts[1] || '';

        const changedFor = passwordChangeUser(request.app, route, sub, request.event);
        if (changedFor !== null && changedFor !== undefined) {
            await withTimeout(sessions.revokeAllForUser(wrap(request.pool), changedFor, 'password_changed'), config.SETTINGS.issueTimeoutMs);
            return payload;
        }
        const flow = loginFlow(request.app, route, sub, request.event, request.headers);
        if (!flow) return payload;
        const auth = await withTimeout(issueForLogin(wrap(request.pool), flow, request.event, payload), config.SETTINGS.issueTimeoutMs);
        // A new top-level field. "token", "result.userData" and "userData[0].token" are unchanged.
        return auth ? Object.assign({}, payload, { auth: auth }) : payload;
    } catch (error) {
        log.error('after_route_error', { app: request.app, error: error.message });
        return payload;
    }
}

// Callback form for MY's callback-style routing.
function afterRouteCallback(request, payload, done) {
    afterRoute(request, payload).then(done).catch((error) => log.error('after_route_error', { error: error.message }));
}

module.exports = { isBrowser, authorize, tokenUser, rejectionPayload, afterRoute, afterRouteCallback, redact };
