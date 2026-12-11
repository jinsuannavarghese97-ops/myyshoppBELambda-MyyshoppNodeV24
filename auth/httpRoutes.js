'use strict';
// POST /auth/session  { code }  -> sets the refresh cookie, returns an access token       (browser)
// POST /auth/refresh            -> rotates; cookie (browser) or { refreshToken } (mobile)
// POST /auth/logout             -> revokes and clears the cookie; safe to repeat
// request: { method, path, headers (lower-case names), body (string) }
const config = require('./config');
const sessions = require('./sessions');
const { wrap } = require('./db');
const log = require('./logger');

const CSRF_HEADER = 'x-auth-request';

// The admin app keeps its own cookie, so signing in or out there never ends the website's session (and the reverse).
const cookieNameFor = (app) => config.cookieName() + (app === 'admin' ? '_admin' : '');

function readCookies(headerValue, name) {
    const values = [];
    String(headerValue || '').split(';').forEach(function (part) {
        const index = part.indexOf('=');
        if (index !== -1 && part.slice(0, index).trim() === name) values.push(part.slice(index + 1).trim());
    });
    return values;
}

// Host-only (no Domain), HttpOnly, Secure, narrow Path.
function buildCookie(value, maxAgeSec, publicPath, name) {
    return (name || config.cookieName()) + '=' + value + '; HttpOnly; Secure; SameSite=' + config.cookieSameSite() + '; Path=' + config.cookiePath(publicPath) + '; Max-Age=' + maxAgeSec;
}

function corsHeaders(origin) {
    if (!origin || config.allowedOrigins().indexOf(origin) === -1) return {};
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'Content-Type, X-Auth-Request',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Vary': 'Origin'
    };
}

function respond(origin, status, body, cookie) {
    return {
        statusCode: status,
        headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Strict-Transport-Security': 'max-age=31536000' }, corsHeaders(origin)),
        cookie: cookie || null,
        body: body
    };
}

// The refresh token is deliberately absent: browsers only ever get it as an HttpOnly cookie.
const webBody = (tokens) => ({ accessToken: tokens.accessToken, expiresIn: tokens.expiresIn, userId: tokens.userId, role: tokens.role });

async function handle(request, getPool) {
    const origin = request.headers.origin || '';
    const publicPath = request.publicPath || request.path;
    const route = (/\/auth\/(session|refresh|logout)\/?$/.exec(request.path || '') || [])[1];
    if (!route) return respond(origin, 404, { errorCode: 'NOT_FOUND' });
    if (request.method === 'OPTIONS') return respond(origin, 204, null);
    if (request.method !== 'POST') return respond(origin, 405, { errorCode: 'METHOD_NOT_ALLOWED' });

    let body;
    try { body = request.body ? JSON.parse(request.body) : {}; } catch (e) { return respond(origin, 400, { errorCode: 'BAD_REQUEST' }); }
    if (!body || typeof body !== 'object') return respond(origin, 400, { errorCode: 'BAD_REQUEST' });
    const cookie = cookieNameFor(body.app);
    const clearedCookie = () => buildCookie('', 0, publicPath, cookie);
    const webSuccess = (to, tokens) => respond(to, 200, webBody(tokens), buildCookie(tokens.refreshToken, config.SETTINGS.refreshTtlSec, publicPath, cookie));

    const browser = !!(origin || request.headers['sec-fetch-site'] || request.headers.cookie);
    // CSRF: SameSite cookie + exact Origin allow-list + a header that forces a CORS preflight.
    if (browser && (config.allowedOrigins().indexOf(origin) === -1 || request.headers[CSRF_HEADER] !== '1')) {
        log.warn('csrf_rejected', { operation: route, reason: config.allowedOrigins().indexOf(origin) === -1 ? 'origin' : 'header' });
        return respond(origin, 403, { errorCode: 'CSRF_REJECTED' });
    }

    try {
        const db = wrap(await getPool());
        const cookies = readCookies(request.headers.cookie, cookie);

        if (route === 'session') {
            if (!browser) return respond(origin, 403, { errorCode: 'FORBIDDEN' });
            const result = await sessions.exchangeLoginCode(db, body.code);
            if (!result.ok) return respond(origin, 401, { errorCode: 'CODE_INVALID' });
            // Logging in again (or as someone else) ends the session this browser held before.
            for (const old of cookies) await sessions.revokeByToken(db, old, 'web', 'replaced_by_login');
            return webSuccess(origin, result);
        }

        const mobileToken = !browser && typeof body.refreshToken === 'string' ? body.refreshToken : null;

        if (route === 'refresh') {
            if (mobileToken) {
                const result = await sessions.rotate(db, mobileToken, 'mobile');
                if (!result.ok) return respond(origin, 401, { errorCode: 'SESSION_INVALID' });
                return respond(origin, 200, Object.assign(webBody(result), { refreshToken: result.refreshToken }));
            }
            if (!browser || !cookies.length) return respond(origin, 401, { errorCode: 'SESSION_INVALID' });
            const result = await sessions.rotate(db, cookies[0], 'web');
            if (!result.ok) return respond(origin, 401, { errorCode: 'SESSION_INVALID' }, clearedCookie());
            return webSuccess(origin, result);
        }

        if (mobileToken) {
            await sessions.revokeByToken(db, mobileToken, 'mobile', 'logout');
            return respond(origin, 200, { success: '1' });
        }
        for (const value of cookies) await sessions.revokeByToken(db, value, 'web', 'logout');
        return respond(origin, 200, { success: '1' }, clearedCookie());
    } catch (error) {
        // 503 (not 401): the client must not treat a server problem as an invalid session.
        log.error('auth_route_error', { operation: route, error: error.message });
        return respond(origin, 503, { errorCode: 'AUTH_UNAVAILABLE' });
    }
}

module.exports = { handle, corsHeaders, buildCookie };
