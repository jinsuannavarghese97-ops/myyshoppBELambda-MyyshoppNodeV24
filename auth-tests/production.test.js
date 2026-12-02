'use strict';
// Behaviour that matters only once deployed: API Gateway paths, cookie settings, cleanup, setting checks.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const config = require('../auth/config');
const gateway = require('../auth/gateway');
const sessions = require('../auth/sessions');
const production = require('../auth/production');
const { wrap } = require('../auth/db');
const { createFakeDb } = require('./fakeDb');
['log', 'warn', 'error'].forEach((name) => { console[name] = () => {}; });

const ORIGIN = 'https://shop.example.test';
// the one Lambda handler, with API Gateway proxy integration
function singleHandler(db) {
    process.env.AUTH_INTEGRATION = 'proxy';
    return gateway.createHandler(async () => { throw new Error('not an API call'); }, async () => db.pool);
}
test.after(() => { delete process.env.AUTH_INTEGRATION; });
function setup() {
    Object.assign(process.env, { AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1', AUTH_ALLOWED_ORIGINS: ORIGIN });
    delete process.env.AUTH_COOKIE_PATH;
    delete process.env.AUTH_COOKIE_SAMESITE;
    return createFakeDb();
}
const headers = { origin: ORIGIN, 'x-auth-request': '1' };
async function openSession(db, event) {
    const code = await sessions.createLoginCode(wrap(db.pool), { userId: '7', role: 'ROLE_BUYER', roleVerified: true, siteId: null, clientType: 'web' });
    const handler = singleHandler(db);
    return handler(Object.assign({ headers, body: JSON.stringify({ code }) }, event), {});
}
const rest = (publicPath, resourcePath) => ({ httpMethod: 'POST', path: resourcePath, requestContext: { path: publicPath } });

test('the cookie path follows the public API Gateway path, including the stage', async () => {
    let response = await openSession(setup(), rest('/PROD_TOKEN/auth/session', '/auth/session'));
    assert.match(response.headers['Set-Cookie'], /; Path=\/PROD_TOKEN\/auth; /);
    response = await openSession(setup(), rest('/auth/session', '/auth/session')); // custom domain
    assert.match(response.headers['Set-Cookie'], /; Path=\/auth; /);
    response = await openSession(setup(), { version: '2.0', rawPath: '/prod/auth/session', requestContext: { http: { method: 'POST' } } });
    assert.match(response.cookies[0], /; Path=\/prod\/auth; /);
    const db = setup();
    process.env.AUTH_COOKIE_PATH = '/api/auth'; // CloudFront prefix
    response = await openSession(db, rest('/PROD_TOKEN/auth/session', '/auth/session'));
    assert.match(response.headers['Set-Cookie'], /; Path=\/api\/auth; /);
    delete process.env.AUTH_COOKIE_PATH;
    for (const strange of ['/a;Domain=evil/auth/session', '/x/auth/session/extra', '', undefined]) assert.strictEqual(config.cookiePath(strange), '/auth');
});

test('refresh and logout use the same path, so the browser really replaces and clears the cookie', async () => {
    const db = setup();
    const opened = await openSession(db, rest('/PROD_TOKEN/auth/session', '/auth/session'));
    const cookie = opened.headers['Set-Cookie'].split(';')[0];
    const handler = singleHandler(db);
    const send = (name, value) => handler(Object.assign({ headers: Object.assign({ cookie: value }, headers), body: '{}' }, rest('/PROD_TOKEN/auth/' + name, '/auth/' + name)), {});
    const refreshed = await send('refresh', cookie);
    assert.match(refreshed.headers['Set-Cookie'], /; Path=\/PROD_TOKEN\/auth; Max-Age=604800$/);
    const out = await send('logout', refreshed.headers['Set-Cookie'].split(';')[0]);
    assert.match(out.headers['Set-Cookie'], /^msn_rt=; .*; Path=\/PROD_TOKEN\/auth; Max-Age=0$/);
});

test('SameSite is Lax unless the cross-site option is chosen', async () => {
    let response = await openSession(setup(), rest('/auth/session', '/auth/session'));
    assert.match(response.headers['Set-Cookie'], /; HttpOnly; Secure; SameSite=Lax; /);
    const db = setup();
    process.env.AUTH_COOKIE_SAMESITE = 'None';
    response = await openSession(db, rest('/auth/session', '/auth/session'));
    assert.match(response.headers['Set-Cookie'], /; HttpOnly; Secure; SameSite=None; Partitioned; /);
    delete process.env.AUTH_COOKIE_SAMESITE;
});

test('old rows are cleaned up occasionally, in small batches, and a failure never matters', async () => {
    const ran = [];
    const db = { query: async (sql) => { ran.push(sql); if (ran.length === 2) throw new Error('no such table'); return {}; } };
    assert.strictEqual(await production.maybeCleanup(db, () => 0.5), false);
    assert.strictEqual(ran.length, 0);
    assert.strictEqual(await production.maybeCleanup(db, () => 0), true);
    assert.strictEqual(ran.length, production.CLEANUP.length);
    assert.ok(ran.every((sql) => /^DELETE FROM auth_[a-z_]+ WHERE .+ LIMIT 500$/.test(sql)));
});

test('missing production settings are named, without values', () => {
    const lambda = { AWS_LAMBDA_FUNCTION_NAME: 'f' };
    const text = production.settingProblems('my', lambda).join(' | ');
    for (const name of ['AUTH_JWT_SECRET_ARN', 'AUTH_INTEGRATION']) assert.ok(text.includes(name), name);
    process.env.AUTH_ALLOWED_ORIGINS = '';
    assert.ok(production.settingProblems('my', lambda).join().includes('AUTH_ALLOWED_ORIGINS'));
    process.env.AUTH_ALLOWED_ORIGINS = ORIGIN;
    assert.deepStrictEqual(production.settingProblems('my', { AWS_LAMBDA_FUNCTION_NAME: 'f', AUTH_INTEGRATION: 'proxy', AUTH_JWT_SECRET_ARN: 'arn' }), []);
});
