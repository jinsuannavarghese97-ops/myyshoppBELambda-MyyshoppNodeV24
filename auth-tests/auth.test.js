'use strict';
// Run: npm run test:auth      (no database, network, SMS, mail or payment is used)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const config = require('../auth/config');
const tokens = require('../auth/tokens');
const sessions = require('../auth/sessions');
const guard = require('../auth/guard');
const hooks = require('../auth/hooks');
const routes = require('../auth/httpRoutes');
const gateway = require('../auth/gateway');
const redact = require('../auth/redact');
const { wrap } = require('../auth/db');
const { createFakeDb } = require('./fakeDb');

const SECRET = crypto.randomBytes(48).toString('hex'); // generated per run; never a real secret
const ORIGIN = 'http://localhost:3000';
const logged = [];
['log', 'warn', 'error'].forEach((name) => { console[name] = (...args) => logged.push(args.map(String).join(' ')); });

function setup() {
    Object.assign(process.env, { AUTH_JWT_SECRET: SECRET, AUTH_JWT_KID: 'k1', AUTH_ALLOWED_ORIGINS: ORIGIN });
    delete process.env.AUTH_JWT_PREVIOUS_SECRET;
    delete process.env.AUTH_JWT_PREVIOUS_KID;
    return createFakeDb();
}
const webIdentity = { userId: '7', role: 'ROLE_BUYER', roleVerified: true, siteId: '3', clientType: 'web' };
const newSession = (db, extra) => sessions.createSession(wrap(db.pool), Object.assign({}, webIdentity, extra));
const claimsOf = (overrides, options, secret) => jwt.sign(
    Object.assign({ typ: 'access', role: 'ROLE_BUYER', sid: 's', clientType: 'web' }, overrides),
    secret || SECRET,
    Object.assign({ algorithm: 'HS256', keyid: 'k1', issuer: 'myyshopp-auth', audience: 'myyshopp-api', subject: '7', expiresIn: 60 }, options));
const bearer = async (db, identity) => ({ authorization: 'Bearer ' + (await newSession(db, identity)).accessToken });

test('all three backends carry an identical auth module', () => {
    const mine = path.join(__dirname, '..', 'auth');
    for (const folder of ['myyshoppBELambda-CartitemcommonNodeV24', 'myShopp-BELambda']) {
        const theirs = path.join(__dirname, '..', '..', folder, 'auth');
        assert.deepStrictEqual(fs.readdirSync(theirs).sort(), fs.readdirSync(mine).sort(), folder);
        for (const name of fs.readdirSync(mine)) assert.strictEqual(fs.readFileSync(path.join(theirs, name), 'utf8'), fs.readFileSync(path.join(mine, name), 'utf8'), folder + '/' + name);
    }
});

test('access tokens: valid, expired, tampered, wrong algorithm/issuer/audience/key, legacy', async () => {
    setup();
    const good = await tokens.signAccessToken(webIdentity, 'sid-1');
    assert.deepStrictEqual((await tokens.verifyAccessToken(good)).identity, { userId: '7', role: 'ROLE_BUYER', siteId: '3', clientType: 'web', sessionId: 'sid-1' });
    const code = async (token) => (await tokens.verifyAccessToken(token)).code;
    assert.strictEqual(await code(claimsOf({}, { expiresIn: -60 })), 'TOKEN_EXPIRED');
    const parts = good.split('.');
    const forged = Buffer.from(JSON.stringify(Object.assign(jwt.decode(good), { sub: '8' }))).toString('base64url');
    assert.strictEqual(await code([parts[0], forged, parts[2]].join('.')), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({}, { algorithm: 'HS512' })), 'TOKEN_INVALID');
    const none = Buffer.from('{"alg":"none","kid":"k1"}').toString('base64url') + '.' + parts[1] + '.';
    assert.strictEqual(await code(none), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({}, { issuer: 'x' })), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({}, { audience: 'x' })), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({}, { keyid: 'unknown' })), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({}, {}, 'z'.repeat(64))), 'TOKEN_INVALID');
    assert.strictEqual(await code(claimsOf({ typ: 'refresh' })), 'TOKEN_INVALID');
    assert.strictEqual(await code(jwt.sign({ userData: [{ userId: 7 }] }, SECRET)), 'TOKEN_INVALID'); // legacy shape
    assert.strictEqual(await code('garbage'), 'TOKEN_INVALID');
});

test('key rotation accepts the previous key; short secrets are refused', async () => {
    setup();
    const old = await tokens.signAccessToken(webIdentity, 'sid');
    Object.assign(process.env, { AUTH_JWT_PREVIOUS_SECRET: SECRET, AUTH_JWT_PREVIOUS_KID: 'k1', AUTH_JWT_SECRET: 'n'.repeat(64), AUTH_JWT_KID: 'k2' });
    assert.ok((await tokens.verifyAccessToken(old)).ok);
    process.env.AUTH_JWT_SECRET = 'short';
    await assert.rejects(() => tokens.signAccessToken(webIdentity, 'sid'));
});

test('only hashes of refresh tokens and codes are stored', async () => {
    const db = setup();
    const first = await newSession(db);
    const code = await sessions.createLoginCode(wrap(db.pool), webIdentity);
    const stored = JSON.stringify([db.sessions, db.codes]);
    assert.ok(!stored.includes(first.refreshToken) && !stored.includes(code));
    assert.ok(stored.includes(tokens.sha256(first.refreshToken)));
});

test('login code works once and expires', async () => {
    const db = setup();
    const one = await sessions.createLoginCode(wrap(db.pool), webIdentity);
    assert.ok((await sessions.exchangeLoginCode(wrap(db.pool), one)).ok);
    assert.ok(!(await sessions.exchangeLoginCode(wrap(db.pool), one)).ok);
    const two = await sessions.createLoginCode(wrap(db.pool), webIdentity);
    db.now += 61;
    assert.ok(!(await sessions.exchangeLoginCode(wrap(db.pool), two)).ok);
});

test('rotation, grace rule and reuse detection', async () => {
    const db = setup();
    const d = wrap(db.pool);
    const first = await newSession(db);
    const second = await sessions.rotate(d, first.refreshToken, 'web');
    assert.ok(second.ok && second.refreshToken !== first.refreshToken);
    // lost response: the old token again within the window -> a new successor, the unused one is dropped
    db.now += 5;
    const retry = await sessions.rotate(d, first.refreshToken, 'web');
    assert.ok(retry.ok);
    assert.strictEqual((await sessions.rotate(d, second.refreshToken, 'web')).reason, 'revoked');
    // after the window, reuse ends the whole family
    db.now += 20;
    assert.strictEqual((await sessions.rotate(d, first.refreshToken, 'web')).reason, 'reuse');
    assert.strictEqual((await sessions.rotate(d, retry.refreshToken, 'web')).reason, 'revoked');
});

test('reuse is detected inside the window once the successor has been used', async () => {
    const db = setup();
    const d = wrap(db.pool);
    const first = await newSession(db);
    const second = await sessions.rotate(d, first.refreshToken, 'web');
    await sessions.rotate(d, second.refreshToken, 'web');
    assert.strictEqual((await sessions.rotate(d, first.refreshToken, 'web')).reason, 'reuse');
});

test('concurrent refresh of one token leaves exactly one usable successor', async () => {
    const db = setup();
    const first = await newSession(db);
    const results = await Promise.all([1, 2, 3].map(() => sessions.rotate(wrap(db.pool), first.refreshToken, 'web')));
    assert.ok(results.every((r) => r.ok));
    assert.strictEqual(db.sessions.filter((s) => s.revokedAt === null && s.rotatedAt === null).length, 1);
});

test('idle expiry, absolute expiry, client type, disabled user and removed role', async () => {
    let db = setup();
    const idle = await newSession(db);
    db.now += config.SETTINGS.refreshTtlSec + 1;
    assert.strictEqual((await sessions.rotate(wrap(db.pool), idle.refreshToken, 'web')).reason, 'expired');

    db = setup();
    let current = await newSession(db);
    for (let i = 0; i < 5; i++) {
        db.now += config.SETTINGS.refreshTtlSec - 10;
        current = await sessions.rotate(wrap(db.pool), current.refreshToken, 'web');
        if (!current.ok) break;
    }
    assert.strictEqual(current.reason, 'expired'); // 30 day limit although used every week

    db = setup();
    const a = await newSession(db);
    assert.strictEqual((await sessions.rotate(wrap(db.pool), a.refreshToken, 'mobile')).reason, 'wrong_client');
    db.users[0].roles = [];
    assert.strictEqual((await sessions.rotate(wrap(db.pool), a.refreshToken, 'web')).reason, 'user_disabled');

    db = setup();
    const b = await newSession(db);
    db.users[0].enabled = false;
    assert.strictEqual((await sessions.rotate(wrap(db.pool), b.refreshToken, 'web')).reason, 'user_disabled');
});

test('a token is not issued for a different account than the one that logged in', async () => {
    const db = setup();
    const built = await sessions.buildIdentity(wrap(db.pool), { userId: 8, loginName: 'buyer@example.test', role: 'ROLE_SELLER', clientType: 'mobile' });
    assert.deepStrictEqual(built, { ok: false, reason: 'user_does_not_match_login' });
    for (const userId of [[7], '7 OR 1=1', { id: 7 }, 0]) {
        assert.strictEqual((await sessions.buildIdentity(wrap(db.pool), { userId, loginName: 'buyer@example.test', role: 'ROLE_BUYER' })).ok, false);
    }
});

test('route matching follows the routers, so casing and extra parts cannot bypass it', () => {
    for (const name of ['getBuyerOrder', 'GETBUYERORDER', 'getbuyerorder/anything', 'getBuyerOrder/a/b']) assert.strictEqual(guard.lookup('my', name).key, 'getbuyerorder', name);
    assert.strictEqual(guard.lookup('my', 'UserDashboardDetails/wishList/x').key, 'userdashboarddetails/wishList');
    assert.strictEqual(guard.lookup('my', 'userDashboardDetails/WISHLIST').rule, null);
    assert.strictEqual(guard.lookup('my', 'userDashboardDetails').rule, null);
    assert.strictEqual(guard.lookup('cart', 'SALECONFIRM').rule, null);
    for (const bad of ['__proto__', 'constructor', undefined, 5, ['getBuyerOrder']]) assert.strictEqual(guard.lookup('cart', bad).rule, null);
});

test('role, ownership and site checks', async () => {
    const rule = guard.lookup('my', 'userDashboardDetails/getBuyerOrder').rule;
    const auth = { identity: { userId: '7', role: 'ROLE_BUYER', siteId: '3' } };
    assert.ok(guard.evaluate(rule, auth, { currentUserId: 7, siteId: '3' }).allowed);
    for (const event of [{ currentUserId: 8 }, {}, { currentUserId: [7] }, { currentUserId: '7 or 1' }]) assert.strictEqual(guard.evaluate(rule, auth, event).reason, 'not_owner');
    assert.strictEqual(guard.evaluate(rule, auth, { currentUserId: '7', siteId: 4 }).reason, 'wrong_site');
    assert.strictEqual(guard.evaluate(rule, { code: 'TOKEN_EXPIRED' }, {}).code, 'TOKEN_EXPIRED');
    assert.strictEqual(guard.evaluate({ access: 'seller', owner: [] }, auth, {}).status, 403);
    // changePassword: the id the handler will use comes from the request token payload
    const change = guard.lookup('my', 'userVerification/changePassword').rule;
    const payload = (id) => ({ token: jwt.sign({ userIdInChangePwrd: id }, 'transport-key'), userIdInChangePwrd: 7 });
    assert.ok(guard.evaluate(change, auth, payload(7)).allowed);
    assert.strictEqual(guard.evaluate(change, auth, payload(8)).reason, 'not_owner');
});

let checkDb;
const check = (extra) => hooks.authorize(Object.assign({ app: 'my', functionName: 'userDashboardDetails/getBuyerOrder', event: { currentUserId: '8' }, headers: {}, pool: checkDb && checkDb.pool }, extra));

test('no setting can switch the access checks off or narrow them', async () => {
    const db = setup();
    checkDb = db;
    const old = ['AUTH_MODE', 'AUTH_ENFORCED_ROUTES', 'AUTH_SCOPE'];
    try {
        for (const values of [[undefined, undefined, undefined], ['off', '', ''], ['observe', '', ''], ['enforce', '', 'none']]) {
            old.forEach((name, i) => { if (values[i] === undefined) delete process.env[name]; else process.env[name] = values[i]; });
            assert.deepStrictEqual(await check(), { status: 401, code: 'TOKEN_MISSING' }, String(values));
            assert.deepStrictEqual(await check({ functionName: 'nothing/here' }), { status: 403, code: 'FORBIDDEN' }, String(values));
        }
    } finally {
        old.forEach((name) => { delete process.env[name]; });
    }
});

test('every protected and unlisted route is blocked when its rule is broken; public stays open', async () => {
    const db = setup();
    checkDb = db;
    assert.deepStrictEqual(await check(), { status: 401, code: 'TOKEN_MISSING' });
    assert.deepStrictEqual(await check({ functionName: 'nothing' }), { status: 403, code: 'FORBIDDEN' });
    assert.deepStrictEqual(await check({ headers: await bearer(db) }), { status: 403, code: 'FORBIDDEN' }); // another buyer's data
    assert.deepStrictEqual(await check({ headers: await bearer(db, { userId: '8', role: 'ROLE_SELLER', siteId: null }) }), { status: 403, code: 'FORBIDDEN' }); // buyer only
    assert.strictEqual(await check({ functionName: 'cmHome', headers: { authorization: 'Bearer junk' } }), null);
    assert.strictEqual(await check({ functionName: 'myOrderSave', event: { orderId: 1 } }), null); // guest-safe: names nobody
    delete process.env.AUTH_JWT_SECRET; // missing secret: fail closed on protected, open on public
    assert.deepStrictEqual(await check({ headers: { authorization: 'Bearer a.b.c' } }), { status: 503, code: 'AUTH_UNAVAILABLE' });
    assert.strictEqual(await check({ functionName: 'cmHome' }), null);
});

const loginPayload = () => ({ success: '1', result: { userData: [{ userId: 7, role: 'ROLE_BUYER', token: 'legacy' }] } });
const loginRequest = (db, extra) => Object.assign({ app: 'my', functionName: 'userlogin', pool: db.pool, headers: null,
    event: { siteId: 3, isBackend: false, token: jwt.sign({ username: 'Buyer@example.test', password: 'p' }, 'transport-key') } }, extra);

test('password login adds a one-time code and leaves existing fields alone', async () => {
    const db = setup();
    const original = loginPayload();
    const result = await hooks.afterRoute(loginRequest(db), original);
    assert.ok(result.auth.code);
    assert.deepStrictEqual(result.result, loginPayload().result);
    assert.ok(!('auth' in original));
    assert.strictEqual(db.codes[0].siteId, '3');
});

test('no token for: failure, isBackend, unapproved flows, or when auth tables fail', async () => {
    const db = setup();
    const cases = [
        [loginRequest(db), { success: '0', result: {} }],
        [loginRequest(db, { event: Object.assign(loginRequest(db).event, { isBackend: true }) }), loginPayload()],
        [loginRequest(db, { functionName: 'userVerification/sms' }), loginPayload()],
        [loginRequest(db, { functionName: 'userVerification/idaLogin' }), loginPayload()],
        [loginRequest(db, { functionName: 'usersignup/verifyOTP' }), loginPayload()],
        [loginRequest(db, { functionName: 'usersignup/signUp' }), loginPayload()],
        [loginRequest(db, { functionName: 'adminSiteUrlDecryption' }), loginPayload()]
    ];
    for (const [request, body] of cases) assert.strictEqual((await hooks.afterRoute(request, body)).auth, undefined, request.functionName);
    db.failAuthTables = true;
    const unchanged = loginPayload();
    assert.strictEqual(await hooks.afterRoute(loginRequest(db), unchanged), unchanged);
});

test('mobile tokens are never given to a browser or without real headers', async () => {
    const db = setup();
    db.users[0].roles = ['ROLE_DELIVERY_BOY'];
    const request = (headers) => loginRequest(db, { app: 'cart', functionName: 'deliveryBoyLogin', headers });
    for (const headers of [null, { origin: ORIGIN }, { 'sec-fetch-site': 'same-origin' }, { cookie: 'a=b' }]) {
        assert.strictEqual((await hooks.afterRoute(request(headers), loginPayload())).auth, undefined);
    }
    const mobile = await hooks.afterRoute(request({}), loginPayload());
    assert.ok(mobile.auth.accessToken && mobile.auth.refreshToken);
});

test('a successful password change revokes that user’s sessions', async () => {
    const db = setup();
    await newSession(db);
    await hooks.afterRoute({ app: 'my', functionName: 'userVerification/changePassword', pool: db.pool, event: { userIdInChangePwrd: 7 } }, { success: '0' });
    assert.strictEqual(db.sessions[0].revokedAt, null);
    await hooks.afterRoute({ app: 'my', functionName: 'userVerification/changePassword', pool: db.pool, event: { userIdInChangePwrd: 7 } }, { success: '1' });
    assert.strictEqual(db.sessions[0].reason, 'password_changed');
});

const call = (db, route, options) => routes.handle(Object.assign({ method: 'POST', path: '/auth/' + route, headers: { origin: ORIGIN, 'x-auth-request': '1' }, body: '{}' }, options), async () => db.pool);
const cookieValue = (response) => /^msn_rt=([^;]*)/.exec(response.cookie)[1];
const withCookie = (value) => ({ headers: { origin: ORIGIN, 'x-auth-request': '1', cookie: 'other=1; msn_rt=' + value } });

test('browser session, refresh and logout use only an HttpOnly cookie', async () => {
    const db = setup();
    const code = await sessions.createLoginCode(wrap(db.pool), webIdentity);
    const opened = await call(db, 'session', { body: JSON.stringify({ code }) });
    assert.strictEqual(opened.statusCode, 200);
    assert.match(opened.cookie, /; HttpOnly; Secure; SameSite=Lax; Path=\/auth; Max-Age=604800$/);
    assert.ok(!/Domain=/i.test(opened.cookie));
    assert.ok(!('refreshToken' in opened.body) && opened.body.accessToken);
    assert.strictEqual(opened.headers['Access-Control-Allow-Origin'], ORIGIN);
    const refreshed = await call(db, 'refresh', withCookie(cookieValue(opened)));
    assert.ok(refreshed.statusCode === 200 && !('refreshToken' in refreshed.body));
    for (let i = 0; i < 2; i++) {
        const out = await call(db, 'logout', withCookie(cookieValue(refreshed)));
        assert.ok(out.statusCode === 200 && /Max-Age=0$/.test(out.cookie));
    }
    assert.strictEqual((await call(db, 'refresh', withCookie(cookieValue(refreshed)))).statusCode, 401);
});

test('CSRF and CORS rejection; a web token cannot use the mobile path', async () => {
    const db = setup();
    const first = await newSession(db);
    for (const headers of [
        { origin: 'https://evil.example', 'x-auth-request': '1', cookie: 'msn_rt=' + first.refreshToken },
        { origin: ORIGIN, cookie: 'msn_rt=' + first.refreshToken },
        { cookie: 'msn_rt=' + first.refreshToken, 'x-auth-request': '1' }
    ]) {
        const response = await call(db, 'refresh', { headers });
        assert.strictEqual(response.statusCode, 403);
    }
    assert.strictEqual((await call(db, 'refresh', { headers: { origin: 'https://evil.example' }, method: 'OPTIONS' })).headers['Access-Control-Allow-Origin'], undefined);
    assert.strictEqual((await call(db, 'refresh', { headers: {}, body: JSON.stringify({ refreshToken: first.refreshToken }) })).statusCode, 401);
    assert.strictEqual(db.sessions[0].revokedAt, null);
    const mobile = await newSession(db, { clientType: 'mobile' });
    const ok = await call(db, 'refresh', { headers: {}, body: JSON.stringify({ refreshToken: mobile.refreshToken }) });
    assert.ok(ok.statusCode === 200 && ok.body.refreshToken && !ok.cookie);
});

test('server trouble is 503 (not a logout)', async () => {
    const db = setup();
    const first = await newSession(db);
    db.failAuthTables = true;
    const response = await call(db, 'refresh', withCookie(first.refreshToken));
    assert.ok(response.statusCode === 503 && !response.cookie);
});

test('proxy adapter keeps headers out of the event and sets the rejection status', async () => {
    let seen;
    process.env.AUTH_INTEGRATION = 'proxy';
    const handler = gateway.createHandler(async (event, context, info) => {
        seen = { event, info: info.headers.authorization };
        info.rejection = { status: 401, code: 'TOKEN_EXPIRED' };
        return { token: 'enc' };
    });
    const response = await handler({ httpMethod: 'POST', requestContext: {}, headers: { Authorization: 'Bearer abc' }, body: '{"functionName":"x"}' }, {});
    delete process.env.AUTH_INTEGRATION;
    assert.deepStrictEqual(seen, { event: { functionName: 'x' }, info: 'Bearer abc' });
    assert.strictEqual(response.statusCode, 401);
    assert.deepStrictEqual(JSON.parse(response.body), { errorCode: 'TOKEN_EXPIRED', token: 'enc' });
});

test('redaction masks secrets in a copy, and auth logs contain no token', async () => {
    const original = { functionName: 'userlogin', token: 't', otpInSms: '1', newPasswordInResetPwrd: 'p', siteId: 3, list: [{ password: 'x', userData: 1 }] };
    const copy = redact(original);
    assert.deepStrictEqual(copy, { functionName: 'userlogin', token: '[REDACTED]', otpInSms: '[REDACTED]', newPasswordInResetPwrd: '[REDACTED]', siteId: 3, list: [{ password: '[REDACTED]', userData: 1 }] });
    assert.strictEqual(original.token, 't');
    const db = setup();
    logged.length = 0;
    const first = await newSession(db);
    const next = await sessions.rotate(wrap(db.pool), first.refreshToken, 'web');
    await check({ functionName: 'x', headers: { authorization: 'Bearer ' + first.accessToken } });
    const text = logged.join('\n');
    assert.ok(logged.length > 0);
    for (const secret of [first.accessToken, first.refreshToken, next.accessToken, next.refreshToken, SECRET]) assert.ok(!text.includes(secret));
});

test('a missing signing key does not use up the refresh token', async () => {
    const db = setup();
    const first = await newSession(db);
    delete process.env.AUTH_JWT_SECRET;
    await assert.rejects(() => sessions.rotate(wrap(db.pool), first.refreshToken, 'web'));
    assert.strictEqual(db.sessions.length, 1);
    assert.strictEqual(db.sessions[0].rotatedAt, null);
});
