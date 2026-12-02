'use strict';
// Loads the REAL index.js with a fake database and fake Secrets Manager, and runs a password buyer login.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Module = require('module');
const jwt = require('jsonwebtoken');
const { createFakeDb } = require('./fakeDb');

const db = createFakeDb();
const LOGIN_KEY = 'test-only-login-key';
const userRow = { userId: 7, firstName: 'T', lastName: 'B', displayName: 'T B', emailId: 'buyer@example.test', mobileNumber: '0000000000', siteBuyerId: 3, authority: 'ROLE_BUYER' };
const errorLog = [];

// Answers the three queries of a buyer password login; everything else goes to the auth fake.
function answer(sql, params) {
    if (sql.includes("config_key = 'loginKey'")) {
        return sql.includes('adminSiteUrl') ? [[{ config_value: LOGIN_KEY }], [{ config_value: 'http://admin.test/' }]] : [{ config_value: LOGIN_KEY }];
    }
    if (sql.startsWith('select password from sec_user')) return []; // changePassword: wrong current password
    if (sql.includes('as secUserId')) return [{ secUserId: 7, authority: 'ROLE_BUYER' }];
    if (sql.includes('as siteBuyerId')) return [[userRow], [], [], [], [], [], []];
    return db.run(sql, params);
}
const pool = {
    query: (sql, params, callback) => { let r; try { r = answer(sql, params); } catch (e) { return callback(Object.assign(e, { sqlMessage: e.message })); } callback(null, r); },
    promise: () => db.pool
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'mysql2') return { createPool: () => pool };
    if (request === '@aws-sdk/client-secrets-manager') {
        return { SecretsManagerClient: class { send() { return Promise.resolve({ SecretString: '{}' }); } }, GetSecretValueCommand: class {} };
    }
    return originalLoad.apply(this, arguments);
};
const output = [];
['log', 'warn', 'error', 'time'].forEach((name) => { console[name] = (...args) => { output.push(args.map((a) => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return ''; } }).join(' ')); }; });
process.env.AWS_REGION = 'ap-south-1';
const backend = require('../index.js');
const encryptDecrypt = require('../encryptDecrypt');
const decrypt = (response) => JSON.parse(JSON.parse(encryptDecrypt.decryptData(response.token)));

const PASSWORD = 'Sup3r-Secret-Pw';
const loginEvent = () => ({ functionName: 'userlogin', isBackend: false, siteId: 3, token: jwt.sign({ username: 'buyer@example.test', password: PASSWORD }, 'transport') });
const context = () => ({});
const ORIGIN = 'https://shop.example.test';

// Events shaped like API Gateway proxy integration: REST API (v1) and HTTP API (v2), with a stage prefix.
function gatewayEvent(path, body, headers = {}, version = '1.0') {
    const common = { headers: Object.assign({}, headers), body: JSON.stringify(body), isBase64Encoded: false };
    if (version === '1.0') return Object.assign({ httpMethod: 'POST', path: path, requestContext: { stage: 'test' } }, common);
    const cookies = common.headers.cookie ? common.headers.cookie.split('; ') : undefined;
    delete common.headers.cookie;
    return Object.assign({ version: '2.0', rawPath: '/test' + path, cookies: cookies, requestContext: { http: { method: 'POST' } } }, common);
}

function setKeys() {
    Object.assign(process.env, { AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1' });
}

test('a login keeps the existing fields and adds auth.code', async () => {
    setKeys();
    const response = await backend.handler(loginEvent(), context());
    assert.deepStrictEqual(Object.keys(response), ['token']);
    const payload = decrypt(response);
    assert.deepStrictEqual(Object.keys(payload).sort(), ['auth', 'errorMessage', 'result', 'success', 'successMessage']);
    assert.strictEqual(payload.success, '1');
    assert.strictEqual(payload.result.userData[0].role, 'ROLE_BUYER');
    assert.ok(payload.result.userData[0].token, 'legacy userData[0].token is kept');
    assert.ok(payload.auth.code);
});

test('login still succeeds when the auth tables are missing', async () => {
    setKeys();
    db.failAuthTables = true;
    const payload = decrypt(await backend.handler(loginEvent(), context()));
    db.failAuthTables = false;
    assert.strictEqual(payload.success, '1');
    assert.strictEqual(payload.auth, undefined);
});

test('through the proxy handler: unlisted route is 403 before any handler runs', async () => {
    setKeys();
    const before = db.statements.length;
    process.env.AUTH_INTEGRATION = 'proxy';
    const response = await backend.handler(gatewayEvent('/myyshopp', { functionName: 'nope' }), context());
    delete process.env.AUTH_INTEGRATION;
    assert.strictEqual(response.statusCode, 403);
    assert.strictEqual(JSON.parse(response.body).errorCode, 'FORBIDDEN');
    assert.strictEqual(db.statements.length, before);
});

test('the login logs no password, login key, request token or issued code', async () => {
    setKeys();
    output.length = 0;
    const event = loginEvent();
    const requestToken = event.token;
    const payload = decrypt(await backend.handler(event, context()));
    const text = output.join('\n');
    for (const secret of [PASSWORD, LOGIN_KEY, requestToken, payload.auth.code, payload.result.userData[0].token]) {
        assert.ok(!text.includes(secret), 'a secret was logged');
    }
});

for (const version of ['1.0', '2.0']) {
    test('Lambda index.handler alone, API Gateway ' + version + ': login, session, protected call, refresh, logout', async () => {
        setKeys();
        Object.assign(process.env, { AUTH_INTEGRATION: 'proxy', AUTH_ALLOWED_ORIGINS: ORIGIN });
        const send = (path, body, headers) => backend.handler(gatewayEvent(path, body, headers, version), context());
        const web = { origin: ORIGIN, 'x-auth-request': '1' };
        const setCookie = (r) => (version === '2.0' ? r.cookies[0] : r.headers['Set-Cookie']);
        try {
            const login = await send('/myyshopp', loginEvent());
            assert.strictEqual(login.statusCode, 200);
            const code = decrypt(JSON.parse(login.body)).auth.code;

            const session = await send('/auth/session', { code }, web);
            assert.strictEqual(session.statusCode, 200);
            assert.match(setCookie(session), /^msn_rt=.+; HttpOnly; Secure; SameSite=Lax; Path=(\/test)?\/auth;/); // HTTP API: the stage is part of the public path
            const access = JSON.parse(session.body).accessToken;
            assert.ok(access && !('refreshToken' in JSON.parse(session.body)));

            const change = (id) => ({ functionName: 'userVerification/changePassword', userIdInChangePwrd: id, oldPasswordInChangePwrd: 'a', newPasswordInChangePwrd: 'b', token: jwt.sign({ userIdInChangePwrd: id, oldPasswordInChangePwrd: 'a', newPasswordInChangePwrd: 'b' }, 'transport') });
            const noToken = await send('/myyshopp', change(7));
            assert.strictEqual(noToken.statusCode, 401);
            assert.strictEqual(JSON.parse(noToken.body).errorCode, 'TOKEN_MISSING');
            assert.strictEqual((await send('/myyshopp', change(8), { authorization: 'Bearer ' + access })).statusCode, 403);
            const allowed = await send('/myyshopp', change(7), { Authorization: 'Bearer ' + access });
            assert.strictEqual(allowed.statusCode, 200);
            assert.strictEqual(decrypt(JSON.parse(allowed.body)).errorMessage, 'Current password does not match'); // the real handler ran

            const cookie = setCookie(session).split(';')[0];
            const refreshed = await send('/auth/refresh', {}, Object.assign({ cookie }, web));
            assert.strictEqual(refreshed.statusCode, 200);
            const next = setCookie(refreshed).split(';')[0];
            assert.notStrictEqual(next, cookie);
            assert.strictEqual((await send('/auth/logout', {}, Object.assign({ cookie: next }, web))).statusCode, 200);
            assert.strictEqual((await send('/auth/refresh', {}, Object.assign({ cookie: next }, web))).statusCode, 401);
        } finally {
            delete process.env.AUTH_INTEGRATION;
        }
    });
}

test('proxy mode: a direct Lambda invocation (warm-up, Lambda-to-Lambda) still gets the original response shape', async () => {
    setKeys();
    process.env.AUTH_INTEGRATION = 'proxy';
    const response = await backend.handler(loginEvent(), context());
    delete process.env.AUTH_INTEGRATION;
    assert.deepStrictEqual(Object.keys(response), ['token']);
});

test('without AUTH_INTEGRATION a request body cannot pose as a gateway request or reach /auth routes', async () => {
    setKeys();
    delete process.env.AUTH_INTEGRATION;
    const before = db.statements.length;
    const fake = Object.assign(gatewayEvent('/auth/session', {}, { authorization: 'Bearer x' }), { functionName: 'nope' });
    const response = await backend.handler(fake, context());
    assert.deepStrictEqual(Object.keys(response), ['token']); // treated as an ordinary body
    assert.strictEqual(decrypt(response).errorCode, 'FORBIDDEN');
    assert.strictEqual(db.statements.length, before);
});
