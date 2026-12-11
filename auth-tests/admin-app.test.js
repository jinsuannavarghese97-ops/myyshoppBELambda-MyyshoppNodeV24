'use strict';
// The admin app (myyshoppAdminV18): its login, its rules on all three backends, and its own cookie. Fake database.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const adminApp = require('../auth/adminApp.json');
const hooks = require('../auth/hooks');
const guard = require('../auth/guard');
const sessions = require('../auth/sessions');
const httpRoutes = require('../auth/httpRoutes');
const { wrap } = require('../auth/db');
const { createFakeDb } = require('./fakeDb');
['log', 'warn', 'error'].forEach((name) => { console[name] = () => {}; });

const PEOPLE = {
    admin: ['23', 'ROLE_ADMIN'], seller: ['20', 'ROLE_SELLER'], store: ['21', 'ROLE_STORE'], groupAdmin: ['25', 'ROLE_GROUP_CATEGORY_ADMIN'],
    ondc: ['26', 'ROLE_ONDC_ADMIN'], care: ['27', 'ROLE_CUSTOMER_CARE'], buyer: ['7', 'ROLE_BUYER']
};

async function setup() {
    Object.assign(process.env, { AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1' });
    const db = createFakeDb();
    db.users.push({ id: 26, email: 'ondc@example.test', mobile: '9000000026', enabled: true, roles: ['ROLE_ONDC_ADMIN'] },
        { id: 27, email: 'care@example.test', mobile: '9000000027', enabled: true, roles: ['ROLE_CUSTOMER_CARE'] },
        { id: 25, email: 'category@example.test', mobile: '9000000025', enabled: true, roles: ['ROLE_GROUP_CATEGORY_ADMIN'] });
    const token = {};
    for (const [name, [userId, role]] of Object.entries(PEOPLE)) {
        token[name] = (await sessions.createSession(wrap(db.pool), { userId, role, roleVerified: true, siteId: null, clientType: 'web' })).accessToken;
    }
    token.mobileSeller = (await sessions.createSession(wrap(db.pool), { userId: '20', role: 'ROLE_SELLER', roleVerified: true, siteId: null, clientType: 'mobile' })).accessToken;
    const status = async (who, app, functionName, event) => ((await hooks.authorize({
        app, functionName, event: event || {}, pool: db.pool, headers: who ? { authorization: 'Bearer ' + token[who] } : {}
    })) || { status: 200 }).status;
    return { db, status };
}

const routesFor = (group) => Object.keys(adminApp.admin).filter((k) => adminApp.admin[k].allow.includes(group));

test('every route the admin backend handles has a rule', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'myShopp-BELambda', 'index.js'), 'utf8')
        .replace(/\/\*[^]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const routes = [...source.matchAll(/functionName *===? *["']([^"']+)["']/g)].map((m) => m[1]);
    assert.ok(routes.length > 400);
    assert.deepStrictEqual(routes.filter((name) => !adminApp.admin[name]), []);
});

test('admin backend: nothing without a token; buyers and mobile tokens are refused everywhere', async () => {
    const { status } = await setup();
    for (const name of Object.keys(adminApp.admin)) {
        assert.strictEqual(await status(null, 'admin', name), 401, name);
        assert.strictEqual(await status('buyer', 'admin', name), 403, name);
        assert.strictEqual(await status('mobileSeller', 'admin', name), 403, name);
        assert.strictEqual(await status('admin', 'admin', name), adminApp.admin[name].allow.includes('admin') ? 200 : 403, name);
    }
});

test('admin backend: unknown or disguised names are blocked, also for an admin', async () => {
    const { status } = await setup();
    for (const name of ['noSuchRoute', '__proto__', 'constructor', undefined, 5, ['savePaymentKey'], 'SAVEPAYMENTKEY', 'savePaymentKey ']) {
        assert.strictEqual(await status('admin', 'admin', name), 403, String(name));
    }
});

test('admin backend: sellers and stores reach only seller-screen routes, and only their own seller and store', async () => {
    const { status } = await setup();
    for (const who of ['seller', 'store']) {
        for (const name of Object.keys(adminApp.admin).filter((k) => !adminApp.admin[k].allow.includes(who))) {
            assert.strictEqual(await status(who, 'admin', name), 403, who + ' ' + name);
        }
        for (const name of routesFor(who)) {
            assert.strictEqual(await status(who, 'admin', name, { storeId: 30, sellerId: '20' }), 200, who + ' own ' + name);
        }
        const name = routesFor(who)[0];
        assert.strictEqual(await status(who, 'admin', name, { storeId: 31 }), 403);
        assert.strictEqual(await status(who, 'admin', name, { sellerId: 90 }), 403);
        assert.strictEqual(await status(who, 'admin', name, { list: [{ StoreId: 31 }] }), 403);
        assert.strictEqual(await status(who, 'admin', name, { storeId: '30 OR 1=1' }), 403);
        assert.strictEqual(await status(who, 'admin', name, { storeId: 'null', sellerId: '' }), 200);
    }
});

test('a store cannot call seller account and seller settings routes', async () => {
    const { status } = await setup();
    for (const name of ['addStore', 'sellerProfile', 'updateSellerProfile', 'saveSiteAndApps', 'emailSettingSave', 'buyFeatures', 'siteReport']) {
        assert.strictEqual(await status('seller', 'admin', name), 200, name);
        assert.strictEqual(await status('store', 'admin', name), 403, name);
    }
});

test('a group category admin reaches only order management, buyer management and its reports', async () => {
    const { status } = await setup();
    for (const [name, entry] of Object.entries(adminApp.admin)) {
        assert.strictEqual(await status('groupAdmin', 'admin', name), entry.allow.includes('groupAdmin') ? 200 : 403, name);
    }
    for (const [app, name] of [['admin', 'savePaymentKey'], ['admin', 'saveUserRole'], ['my', 'admin/addStore'], ['my', 'saveSetPermission'], ['cart', 'saveTaxGroupDetails']]) {
        assert.strictEqual(await status('groupAdmin', app, name), 403, name);
        assert.strictEqual(await status('admin', app, name), 200, name);
    }
    for (const [app, name] of [['admin', 'buyerManagementListing'], ['my', 'pothys/orderManagementMain'], ['cart', 'assignDeliveryBoyOrders']]) {
        assert.strictEqual(await status('groupAdmin', app, name), 200, name);
    }
});

test('ONDC and customer care cannot manage orders', async () => {
    const { status } = await setup();
    for (const who of ['ondc', 'care']) {
        for (const [app, name] of [['my', 'pothys/changeStatus'], ['my', 'pothys/cancelOndcItem'], ['cart', 'saleOrderItemQuantityCancel'], ['cart', 'assignDeliveryBoyOrders']]) {
            assert.strictEqual(await status(who, app, name), 403, who + ' ' + name);
        }
    }
});

test('ONDC admin and customer care reach only the ONDC screens\' routes', async () => {
    const { status } = await setup();
    for (const who of ['ondc', 'care']) {
        for (const [name, entry] of Object.entries(adminApp.admin)) {
            assert.strictEqual(await status(who, 'admin', name), entry.allow.includes('ondc') ? 200 : 403, who + ' ' + name);
        }
        assert.strictEqual(await status(who, 'my', 'admin/ondcOrderDetails'), 200);
        assert.strictEqual(await status(who, 'my', 'getItemTaxGroupDetails'), 403);
    }
});

test('a route is open only to the roles whose screens call it, admin included', async () => {
    const { status } = await setup();
    const check = async (name, allowed) => {
        for (const who of ['admin', 'seller', 'store', 'groupAdmin', 'ondc']) {
            assert.strictEqual(await status(who, 'admin', name), allowed.includes(who) ? 200 : 403, who + ' ' + name);
        }
    };
    await check('updateSellerProfile', ['seller']);
    await check('activateOrDeactivateBrand', ['seller', 'store']);
    await check('savePaymentKey', ['admin']);
});

test('change password: the roles with that screen, only for their own account', async () => {
    const { status } = await setup();
    for (const [who, [userId]] of Object.entries(PEOPLE)) {
        if (who === 'buyer') continue;
        const expected = adminApp.my['userverification/changePassword'].allow.includes(who) ? 200 : 403;
        assert.strictEqual(await status(who, 'my', 'userverification/changePassword', { userIdInChangePwrd: userId }), expected, who);
        assert.strictEqual(await status(who, 'my', 'userverification/changePassword', { userIdInChangePwrd: 7 }), 403, who);
    }
});

test('the admin app entries never change what a guest or a buyer may do', () => {
    const policy = require('../auth/policy.json');
    const buyer = { identity: { userId: '7', role: 'ROLE_BUYER', siteId: null, clientType: 'web' } };
    for (const app of ['my', 'cart']) {
        for (const key of Object.keys(adminApp[app])) {
            assert.ok(policy[app][key], key);
            const merged = guard.lookup(app, key).rule;
            for (const auth of [null, buyer]) {
                for (const event of [{}, { buyerId: 7, orderId: 501, userIdInChangePwrd: 7 }, { buyerId: 8, orderId: 502 }]) {
                    assert.deepStrictEqual(guard.evaluate(merged, auth, event), guard.evaluate(policy[app][key], auth, event), key);
                }
            }
        }
    }
});

const login = (db, role, extra) => hooks.afterRoute({
    app: 'my', functionName: 'userlogin', headers: {}, pool: db.pool,
    event: Object.assign({ isBackend: true, siteId: '1', token: jwt.sign({ username: 'admin@example.test', password: 'p' }, 'transport') }, extra)
}, { success: '1', result: { userData: [{ userId: 23, emailId: 'admin@example.test', role }] } });

test('admin app login: a one-time code only for an admin app role and the account that logged in', async () => {
    const { db } = await setup();
    const reply = await login(db, 'ROLE_ADMIN');
    assert.ok(reply.auth.code);
    assert.strictEqual(db.codes.length, 1);
    assert.strictEqual((await login(db, 'ROLE_BUYER')).auth, undefined);
    assert.strictEqual((await login(db, 'ROLE_DELIVERY_BOY')).auth, undefined);
    assert.strictEqual((await login(db, 'ROLE_ADMIN', { token: jwt.sign({ username: 'other@example.test' }, 'transport') })).auth, undefined);
});

test('the admin app has its own refresh cookie, in the same session table', async () => {
    const { db } = await setup();
    process.env.AUTH_ALLOWED_ORIGINS = 'http://localhost:3000';
    const call = (route, body, cookie) => httpRoutes.handle({
        method: 'POST', path: '/auth/' + route, body: JSON.stringify(body),
        headers: { origin: 'http://localhost:3000', 'x-auth-request': '1', cookie: cookie || '' }
    }, async () => db.pool);

    const code = (await login(db, 'ROLE_ADMIN')).auth.code;
    const session = await call('session', { code, app: 'admin' }, 'msn_rt=' + 'w'.repeat(43));
    assert.strictEqual(session.statusCode, 200);
    assert.ok(session.cookie.startsWith('msn_rt_admin='));
    const value = session.cookie.split(';')[0].split('=')[1];

    // the website (no "app") neither sees nor clears the admin cookie
    assert.strictEqual((await call('refresh', {}, 'msn_rt_admin=' + value)).statusCode, 401);
    assert.ok((await call('logout', {}, 'msn_rt_admin=' + value)).cookie.startsWith('msn_rt=;'));
    const refreshed = await call('refresh', { app: 'admin' }, 'msn_rt_admin=' + value);
    assert.strictEqual(refreshed.statusCode, 200);
    assert.strictEqual(refreshed.body.role, 'ROLE_ADMIN');
    assert.ok(refreshed.cookie.startsWith('msn_rt_admin='));
});
