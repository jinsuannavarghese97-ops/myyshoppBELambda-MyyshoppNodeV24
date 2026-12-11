'use strict';
// Attempts to get around the access checks. Fake database; no network.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const policy = require('../auth/policy.json');
const adminApp = require('../auth/adminApp.json');
const hooks = require('../auth/hooks');
const guard = require('../auth/guard');
const sessions = require('../auth/sessions');
const { wrap } = require('../auth/db');
const { createFakeDb } = require('./fakeDb');
['log', 'warn', 'error'].forEach((name) => { console[name] = () => {}; });

async function setup() {
    Object.assign(process.env, { AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1' });
    const db = createFakeDb();
    const mine = await sessions.createSession(wrap(db.pool), { userId: '7', role: 'ROLE_BUYER', roleVerified: true, siteId: '3', clientType: 'web' });
    const run = (functionName, event, token) => hooks.authorize({ app: 'my', functionName, event, pool: db.pool,
        headers: token === null ? {} : { authorization: 'Bearer ' + (token || mine.accessToken) } });
    return { db, mine, run };
}
const buyerRoutes = Object.keys(policy.my).filter((k) => policy.my[k].access === 'buyer');

// A request in which every checked field belongs to user 7, or to user 8 for the field named "other".
const OWN = { order: [501, 502], address: [601, 602], wishlist: [701, 702] };
function eventFor(rule, other) {
    const event = {};
    for (const spec of rule.owner) {
        const field = typeof spec === 'string' ? spec : spec.field || spec.payloadField;
        const values = spec.resource ? OWN[spec.resource] : [7, 8];
        event[field] = values[field === other ? 1 : 0];
    }
    return event;
}

test('buyer routes: every route needs a token, allows own data and blocks each field pointing at another user', async () => {
    const { run } = await setup();
    assert.strictEqual(buyerRoutes.length, 23);
    for (const key of buyerRoutes) {
        const rule = policy.my[key];
        assert.ok(guard.isEnforceable(rule), key);
        assert.deepStrictEqual(await run(key, eventFor(rule), null), { status: 401, code: 'TOKEN_MISSING' }, key);
        assert.strictEqual(await run(key, eventFor(rule)), null, key + ' own data');
        for (const spec of rule.owner) {
            const field = typeof spec === 'string' ? spec : spec.field || spec.payloadField;
            assert.deepStrictEqual(await run(key, eventFor(rule, field)), { status: 403, code: 'FORBIDDEN' }, key + ' ' + field);
        }
    }
});

test('every listed name for the same data refuses another user; unlisted second names are admin only', async () => {
    const { run } = await setup();
    for (const [name, event] of [
        ['userDashboardDetails/getBuyerOrder', { currentUserId: 8 }], ['getfeedback/feedBack', { buyerId: 8 }], ['common/feedBack', { buyerId: 8 }],
        ['userDashboardDetails/trackOrder', { buyerId: 8 }], ['userDashboardDetails/wishList', { currentUserId: 8 }]
    ]) assert.deepStrictEqual(await run(name, event), { status: 403, code: 'FORBIDDEN' }, name);
    // not in the buyer API list, so a buyer is refused even for their own data
    for (const [name, event] of [
        ['getBuyerOrder', { currentUserId: 7 }], ['GETBUYERORDER/x', { currentUserId: 7 }], ['getTrackOrder', { buyerId: 7 }], ['getWishList', { userId: 7 }],
        ['getPersonalInformation', { currentUserId: 7 }], ['getBuyerOrderDetails', { orderId: 501 }]
    ]) assert.deepStrictEqual(await run(name, event), { status: 403, code: 'FORBIDDEN' }, name);
});

test('tricky values are refused', async () => {
    const { run } = await setup();
    for (const id of ['501abc', '501 OR 1=1', ' 501', [501], { id: 501 }, true, -1, 5.5, 999, '', 0, undefined]) {
        assert.strictEqual((await run('checkout/cancelOrder', { orderId: id }) || {}).status, 403, JSON.stringify(id));
    }
    for (const id of ['7abc', '07', [7], { toString: () => '7' }]) {
        assert.strictEqual((await run('userDashboardDetails/getBuyerOrder', { currentUserId: id }) || {}).status, 403, String(id));
    }
    // "no existing address" values create a new one; anything else must be the caller's own address
    for (const empty of [undefined, null, '', 0, '0']) assert.strictEqual(await run('savedeliveryaddress', { buyerId: 7, buyerDeliveryAddressId: empty }), null);
    for (const bad of [602, '602', '0x25a', '00', []]) assert.strictEqual((await run('savedeliveryaddress', { buyerId: 7, buyerDeliveryAddressId: bad }) || {}).status, 403, String(bad));
});

test('logout, password change or disabling the user ends access immediately, not after 15 minutes', async () => {
    for (const end of [
        (s) => sessions.revokeByToken(wrap(s.db.pool), s.mine.refreshToken, 'web', 'logout'),
        (s) => sessions.revokeAllForUser(wrap(s.db.pool), 7, 'password_changed'),
        (s) => { s.db.users[0].enabled = false; }
    ]) {
        const s = await setup();
        assert.strictEqual(await s.run('userDashboardDetails/getBuyerOrder', { currentUserId: 7 }), null);
        await end(s);
        assert.deepStrictEqual(await s.run('userDashboardDetails/getBuyerOrder', { currentUserId: 7 }), { status: 401, code: 'TOKEN_INVALID' });
    }
});

test('a rotated session stays valid; a database failure blocks protected routes only', async () => {
    const s = await setup();
    await sessions.rotate(wrap(s.db.pool), s.mine.refreshToken, 'web');
    assert.strictEqual(await s.run('userDashboardDetails/getBuyerOrder', { currentUserId: 7 }), null);
    s.db.run = () => { throw new Error('down'); };
    assert.deepStrictEqual(await s.run('userDashboardDetails/getBuyerOrder', { currentUserId: 7 }), { status: 503, code: 'AUTH_UNAVAILABLE' });
    assert.strictEqual(await s.run('cmHome', {}), null);
});

test('address handlers put only 0 or 1 into the SQL text, so a valid token cannot inject SQL', () => {
    const attack = "false, is_active=0 WHERE buyer_id=8; DELETE FROM buyer_delivery_address; -- ";
    for (const [file, method] of [['../saveDeliveryAddress/index.js', 'index'], ['../checkOut/saveBuyerDeliveryAddress.js', 'saveBuyerDeliveryAddress']]) {
        const handler = require(file);
        for (const addressId of [0, 601]) {
            const queries = [];
            const client = { query: (sql) => queries.push(sql) };
            handler[method](client, {}, { buyerId: 7, buyerDeliveryAddressId: addressId, isDefaultAddress: attack, billingSameAsShipping: true }, () => {});
            assert.ok(queries.length >= 1, file);
            assert.ok(!queries.join(' ').includes('DELETE FROM'), file + ' injected');
        }
    }
});

const PEOPLE = { mappingAdmin: ['24', 'ROLE_MAPPING_ADMIN'], categoryAdmin: ['25', 'ROLE_GROUP_CATEGORY_ADMIN'], buyer: ['7', 'ROLE_BUYER'], seller: ['20', 'ROLE_SELLER'], store: ['21', 'ROLE_STORE'], rider: ['22', 'ROLE_DELIVERY_BOY'], admin: ['23', 'ROLE_ADMIN'] };
async function everyone() {
    const s = await setup();
    s.db.users.push({ id: 24, email: 'mapping@example.test', mobile: '9000000024', enabled: true, roles: ['ROLE_MAPPING_ADMIN'] },
        { id: 25, email: 'category@example.test', mobile: '9000000025', enabled: true, roles: ['ROLE_GROUP_CATEGORY_ADMIN'] });
    const token = {};
    for (const [name, [userId, role]] of Object.entries(PEOPLE)) {
        token[name] = (await sessions.createSession(wrap(s.db.pool), { userId, role, roleVerified: true, siteId: null, clientType: 'web' })).accessToken;
    }
    const as = (who, app, functionName, event) => hooks.authorize({ app, functionName, event: event || {}, pool: s.db.pool,
        headers: who ? { authorization: 'Bearer ' + token[who] } : {} });
    return { s, as };
}
const status = async (promise) => ((await promise) || { status: 200 }).status;

const NOT_BUYERS = ['seller', 'store', 'rider', 'admin', 'mappingAdmin', 'categoryAdmin'];

test('every one of the 316 routes has a rule, and each behaves as its class says', async () => {
    const { as } = await everyone();
    const count = {};
    let total = 0;
    for (const app of ['my', 'cart']) {
        for (const [key, rule] of Object.entries(policy[app])) {
            total++;
            count[rule.access] = (count[rule.access] || 0) + 1;
            assert.ok(['public', 'authFlow', 'system', 'optional', 'buyer', 'admin'].includes(rule.access), key);
            assert.ok(guard.isEnforceable(rule), key);
            const anonymous = await status(as(null, app, key, {}));
            // routes the admin app calls also admit its roles (tokens here are web tokens)
            const extra = adminApp[app][key];
            const opened = (who) => !!extra && !extra.owner && extra.allow.includes(who === 'categoryAdmin' ? 'groupAdmin' : who);
            if (['public', 'authFlow', 'system', 'optional'].includes(rule.access)) assert.strictEqual(anonymous, 200, key + ' must stay open to guests');
            else assert.strictEqual(anonymous, 401, key + ' must need a token');
            if (rule.access === 'optional') {
                assert.strictEqual(await status(as(null, app, key, { buyerId: 7 })), 401, key);
                assert.strictEqual(await status(as('buyer', app, key, {})), 200, key);
                assert.strictEqual(await status(as('buyer', app, key, { nested: [{ list: { BuyerId: 8 } }] })), 403, key);
                assert.strictEqual(await status(as('buyer', app, key, { nested: [{ buyerId: 7 }] })), 200, key);
                for (const who of NOT_BUYERS) assert.strictEqual(await status(as(who, app, key, {})), opened(who) ? 200 : 403, key + ' ' + who);
            }
            if (rule.access === 'buyer') {
                for (const who of NOT_BUYERS) assert.strictEqual(await status(as(who, app, key, {})), opened(who) ? 200 : 403, key + ' ' + who);
            }
            if (rule.access === 'admin') {
                for (const who of ['buyer', 'seller', 'store', 'rider']) assert.strictEqual(await status(as(who, app, key, {})), opened(who) ? 200 : 403, key + ' ' + who);
                // without an entry only ROLE_ADMIN; with one, exactly the roles it names
                for (const who of ['admin', 'mappingAdmin', 'categoryAdmin']) {
                    const allowed = extra ? opened(who) : who === 'admin';
                    if (!extra || !extra.owner) assert.strictEqual(await status(as(who, app, key, {})), allowed ? 200 : 403, key + ' ' + who);
                }
            }
        }
    }
    assert.strictEqual(total, 316);
    assert.deepStrictEqual(count, { public: 38, authFlow: 13, system: 2, optional: 32, buyer: 23, admin: 208 });
});

test('order invoice: the buyer, the seller or store of the order, and admins; the unlisted name is admin only', async () => {
    const { as } = await everyone();
    assert.strictEqual(await status(as('buyer', 'my', 'rtOrderDetails', { orderId: 501 })), 200);
    assert.strictEqual(await status(as('buyer', 'my', 'rtOrderDetails', { orderId: 502 })), 403);
    assert.strictEqual(await status(as('buyer', 'my', 'rtOrderDetails', { orderId: '501abc' })), 403);
    assert.strictEqual(await status(as(null, 'my', 'rtOrderDetails', { orderId: 501 })), 401);
    for (const who of ['seller', 'store', 'admin', 'categoryAdmin']) assert.strictEqual(await status(as(who, 'my', 'rtOrderDetails', { orderId: 501 })), 200, who);
    assert.strictEqual(await status(as('mappingAdmin', 'my', 'rtOrderDetails', { orderId: 501 })), 403); // no order screens
    for (const who of ['seller', 'store']) assert.strictEqual(await status(as(who, 'my', 'rtOrderDetails', { orderId: 502 })), 403, who);
    assert.strictEqual(await status(as('rider', 'my', 'rtOrderDetails', { orderId: 501 })), 403);
    assert.strictEqual(await status(as('admin', 'my', 'getBuyerOrderDetails', { orderId: 502 })), 200);
    assert.strictEqual(await status(as('buyer', 'my', 'getBuyerOrderDetails', { orderId: 501 })), 403);
});

test('delivery order list is admin only', async () => {
    const { as } = await everyone();
    assert.strictEqual(await status(as('admin', 'cart', 'deliveryBoyOrderListing', { deliveryBoyId: 80 })), 200);
    for (const who of ['buyer', 'rider']) assert.strictEqual(await status(as(who, 'cart', 'deliveryBoyOrderListing', { deliveryBoyId: 80 })), 403, who);
});

test('guest checkout still works, and a very deep request cannot hide a user id', async () => {
    const { as } = await everyone();
    for (const event of [{}, { buyerId: '' }, { buyerId: '0', userId: null }, { items: [{ buyerId: 'null' }] }]) {
        assert.strictEqual(await status(as(null, 'cart', 'itemBeforePayment', event)), 200, JSON.stringify(event));
    }
    let deep = { buyerId: 8 };
    for (let i = 0; i < 12; i++) deep = { wrap: deep };
    assert.strictEqual(await status(as(null, 'cart', 'saleConfirm', deep)), 403);
});

test('only login and system routes outside the buyer, guest and admin rules are open without a token', async () => {
    const s = await setup();
    let outside = 0;
    for (const app of ['my', 'cart']) {
        for (const [key, rule] of Object.entries(policy[app])) {
            const result = await hooks.authorize({ app, functionName: key, event: {}, headers: {}, pool: s.db.pool });
            if (rule.access === 'admin') assert.deepStrictEqual(result, { status: 401, code: 'TOKEN_MISSING' }, key);
            if (rule.web || rule.access === 'admin') continue;
            outside++;
            assert.ok(['authFlow', 'system'].includes(rule.access), key);
            assert.strictEqual(result, null, key);
        }
    }
    assert.strictEqual(outside, 7);
    assert.deepStrictEqual(await s.run('pharmacy/listRecord', { buyerId: 8 }), { status: 403, code: 'FORBIDDEN' });
    assert.strictEqual(await s.run('pharmacy/listRecord', { buyerId: 7, siteId: 3, storeId: 30 }), null);
});

test('guest routes: guests and buyers pass, a valid token of another role is refused, a bad token is ignored', async () => {
    const s = await setup();
    const seller = (await sessions.createSession(wrap(s.db.pool), { userId: '20', role: 'ROLE_SELLER', roleVerified: true, siteId: null, clientType: 'web' })).accessToken;
    for (const [app, name] of [['cart', 'saleConfirm'], ['my', 'myOrderSave'], ['my', 'cmMyOrderSave']]) {
        const call = (headers) => hooks.authorize({ app, functionName: name, event: {}, headers, pool: s.db.pool });
        assert.strictEqual(await call({}), null, name);
        assert.strictEqual(await call({ authorization: 'Bearer ' + s.mine.accessToken }), null, name);
        assert.strictEqual(await call({ authorization: 'Bearer junk' }), null, name);
        assert.deepStrictEqual(await call({ authorization: 'Bearer ' + seller }), { status: 403, code: 'FORBIDDEN' }, name);
    }
    delete process.env.AUTH_JWT_SECRET; // a guest request must not depend on the signing key
    assert.strictEqual(await hooks.authorize({ app: 'cart', functionName: 'saleConfirm', event: {}, headers: { authorization: 'Bearer ' + seller }, pool: s.db.pool }), null);
});
