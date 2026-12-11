'use strict';
// Loads the REAL admin backend (myShopp-BELambda/index.js) with a fake database, behind proxy integration.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const Module = require('module');
const { createFakeDb } = require('./fakeDb');

const db = createFakeDb();
const appQueries = []; // queries made by the admin handlers themselves (not by the login check)
const pool = {
    query: (sql, params, callback) => {
        const done = typeof params === 'function' ? params : callback;
        appQueries.push(sql);
        done(null, [[], [], [], []]);
    },
    promise: () => db.pool
};

// The admin folder has no node_modules of its own: use this backend's, as its local server does.
process.env.NODE_PATH = path.join(__dirname, '..', 'node_modules');
Module._initPaths();
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'mysql2') return { createPool: () => pool };
    if (request === '@aws-sdk/client-secrets-manager') {
        return { SecretsManagerClient: class { send() { return Promise.resolve({ SecretString: '{}' }); } }, GetSecretValueCommand: class {} };
    }
    return originalLoad.apply(this, arguments);
};
['log', 'warn', 'error', 'time'].forEach((name) => { console[name] = () => {}; });

Object.assign(process.env, { AWS_REGION: 'ap-south-1', AUTH_INTEGRATION: 'proxy', AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1' });
const backend = require('../../myShopp-BELambda/index.js');
const encryptDecrypt = require('../../myShopp-BELambda/Common/encryptDecrypt.js');
const sessions = require('../../myShopp-BELambda/auth/sessions');
const { wrap } = require('../../myShopp-BELambda/auth/db');
const decrypt = (body) => JSON.parse(JSON.parse(encryptDecrypt.decryptData(body.token)));

const send = async (event, token) => {
    const reply = await backend.handler({
        httpMethod: 'POST', path: '/myshopp', requestContext: {}, body: JSON.stringify(event),
        headers: token ? { Authorization: 'Bearer ' + token } : {}
    }, {});
    return { status: reply.statusCode, body: JSON.parse(reply.body) };
};

test('without a token the handler is never reached', async () => {
    appQueries.length = 0;
    const reply = await send({ functionName: 'userRoleListing' });
    assert.strictEqual(reply.status, 401);
    assert.strictEqual(reply.body.errorCode, 'TOKEN_MISSING');
    assert.strictEqual(decrypt(reply.body).success, '0');
    assert.deepStrictEqual(appQueries, []);
});

test('a direct (non proxy) invocation has no headers and is refused', async () => {
    appQueries.length = 0;
    const result = await backend.handler({ functionName: 'userRoleListing' }, {});
    assert.strictEqual(decrypt(result).success, '0');
    assert.deepStrictEqual(appQueries, []);
});

test('with an admin token the original handler runs and replies in its original shape; logout ends it', async () => {
    const session = await sessions.createSession(wrap(pool), { userId: '23', role: 'ROLE_ADMIN', roleVerified: true, siteId: null, clientType: 'web' });
    appQueries.length = 0;
    const reply = await send({ functionName: 'userRoleListing' }, session.accessToken);
    assert.strictEqual(reply.status, 200);
    assert.deepStrictEqual(Object.keys(reply.body), ['token']);
    assert.ok(appQueries.length > 0, 'the handler queried the database');

    await sessions.revokeByToken(wrap(pool), session.refreshToken, 'web', 'logout');
    assert.strictEqual((await send({ functionName: 'userRoleListing' }, session.accessToken)).status, 401);
});

test('SQL injection from a logged-in admin app user is stopped before any handler query', async () => {
    const session = await sessions.createSession(wrap(pool), { userId: '23', role: 'ROLE_ADMIN', roleVerified: true, siteId: null, clientType: 'web' });
    appQueries.length = 0;
    const reply = await send({ functionName: 'userRoleListing', storeId: "1) OR 1=1; DROP TABLE sec_user" }, session.accessToken);
    assert.strictEqual(decrypt(reply.body).errorMessage, 'Invalid request');
    assert.deepStrictEqual(appQueries, []);
});
