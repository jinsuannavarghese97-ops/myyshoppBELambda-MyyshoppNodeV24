'use strict';
// Attack and regression tests for the 2026-12-07 audit fixes. Real handlers, fake database, mail and gateway.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

process.env.NODE_PATH = path.join(__dirname, '..', 'node_modules');
Module._initPaths();

const sent = [];
let gateway = {};
const gatewayUrls = [];
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'nodemailer') return { createTransport: () => ({ sendMail: (options, done) => { sent.push(options); done(null, {}); } }) };
    if (request === 'request') return (options, done) => { gatewayUrls.push(options.url || options.uri); done(null, {}, JSON.stringify(gateway)); };
    if (request === 'aws-sdk') return { SES: class {}, S3: class {} };
    return originalLoad.apply(this, arguments);
};
['log', 'warn', 'error'].forEach((name) => { console[name] = () => {}; });

const configuration = require('../getStoreData/configuration');
const razor = require('../admin/saveRazorPaymentDetails');
const paymentOptions = require('../checkOut/getPaymentOptions');
const ADMIN = path.join(__dirname, '..', '..', 'myShopp-BELambda');

const call = (handler, client, event) => new Promise((resolve) => handler(client, {}, event, resolve));
// answers(sql) returns the rows for a query
const fakeClient = (answers) => {
    const queries = [];
    return { queries, query: (sql, params, done) => { queries.push({ sql, params }); done(null, answers(sql, params)); } };
};

test('C1: credential and unlisted settings cannot be read without a login', async () => {
    const client = fakeClient(() => [{ config_value: 'TOP-SECRET' }]);
    for (const configKey of ['razorpaykeysecret', 'loginKey', 's3bucketSecretKey', 'smsApiPassword', 'adminStoreDigEmail', ['WorldlineUrl'], undefined]) {
        const reply = await call(configuration.configuration, client, { configKey });
        assert.strictEqual(reply.success, '0', String(configKey));
        assert.ok(!JSON.stringify(reply).includes('TOP-SECRET'));
    }
    assert.strictEqual(client.queries.length, 0, 'the database is not even asked');
});

test('C1: the setting the website uses still works; added keys work but never credentials', async () => {
    const client = fakeClient(() => [{ config_value: 'https://pay.example' }]);
    assert.strictEqual((await call(configuration.configuration, client, { configKey: 'WorldlineUrl' })).success, '1');
    process.env.PUBLIC_CONFIG_KEYS = 'supportPhone, loginKey';
    assert.strictEqual((await call(configuration.configuration, client, { configKey: 'supportPhone' })).success, '1');
    assert.strictEqual((await call(configuration.configuration, client, { configKey: 'loginKey' })).success, '0');
    delete process.env.PUBLIC_CONFIG_KEYS;
});

test('C4: the follow-up mail route sends nothing the caller supplies', async () => {
    sent.length = 0;
    const evil = { to: 'victim@example.com', subject: 'x', html: 'y', attachments: [{ path: '/var/task/config.json' }] };
    const reply = await call(razor.sendMailRazorPaymentDetails, fakeClient(() => []), { mailOptions: evil, mailOptions1: evil });
    assert.strictEqual(reply.success, '1');
    assert.deepStrictEqual(sent, []);
});

const subscriptionDb = (alreadySaved) => fakeClient((sql) => {
    if (sql.includes("'razorpaykeyid'")) return [[{ config_value: 'id' }], [{ config_value: 'secret' }], [{ config_value: 'cc@shop.example' }], [{ config_value: 'admin@shop.example' }]];
    if (sql.startsWith('SELECT id FROM subscription_razorpay_details')) return alreadySaved ? [{ id: 1 }] : [];
    if (sql.startsWith('INSERT INTO subscription_razorpay_details')) return { insertId: 9 };
    return [{ email_id: 'buyer@example.com', name: '<a href="https://phish.example">click</a>', amount: 10000, plan_name: 'Basic' }];
});
const pay = (db, paymentId) => call(razor.saveRazorPaymentDetails, db, { paymentId, subscriptionPlanDetailsId: 1, subscriptionSellerDetailsId: 2 });

test('C4: a real payment sends both mails once, to stored addresses, with names escaped', async () => {
    sent.length = 0;
    gateway = { id: 'pay_ABC123', status: 'captured', amount: 10000 };
    const reply = await pay(subscriptionDb(false), 'pay_ABC123');
    assert.strictEqual(reply.success, '1');
    assert.strictEqual(reply.razorPayData.paymentId, 9);
    assert.strictEqual(reply.mailOptions, undefined);
    assert.deepStrictEqual(sent.map((m) => m.to), ['admin@shop.example', 'buyer@example.com']);
    assert.ok(!sent[0].html.includes('<a href='), 'typed name is not HTML');
    assert.ok(sent.every((m) => m.disableFileAccess && m.disableUrlAccess));
});

test('C4: no mail for a repeated, unpaid or malformed payment id', async () => {
    sent.length = 0;
    gateway = { id: 'pay_ABC123', status: 'captured', amount: 10000 };
    await pay(subscriptionDb(true), 'pay_ABC123');
    gateway = { id: 'pay_ABC123', status: 'failed', amount: 10000 };
    await pay(subscriptionDb(false), 'pay_ABC123');
    gatewayUrls.length = 0;
    assert.strictEqual((await pay(subscriptionDb(false), '../orders?x=1')).success, '0');
    assert.deepStrictEqual(gatewayUrls, []);
    assert.deepStrictEqual(sent, []);
});

test('C5: checkout payment options carry no account secrets', async () => {
    const row = { paymentGatewayId: 7, squareAccessToken: 'SQ-SECRET', phonepeSalt: 'PP-SECRET', squareApploicationId: 'app' };
    const client = fakeClient(() => [[{ type: 5, title: 'Online' }], [], [], [row]]);
    const reply = await call(paymentOptions.getPaymentOptions, client, { storeId: '4' });
    const text = JSON.stringify(reply);
    assert.ok(!text.includes('SQ-SECRET') && !text.includes('PP-SECRET'));
    assert.strictEqual(reply.result.paymentOptions[0].payResult[0].squareApploicationId, 'app');
    assert.ok(!/square_access_token|phonepe_salt/.test(client.queries[0].sql));
});

test('admin: the social and SMS test routes make no outside call', () => {
    for (const [file, name] of [['facebook', 'facebook'], ['instegram', 'instegram'], ['Common/twilloSms', 'sendData']]) {
        gatewayUrls.length = 0;
        let reply;
        require(path.join(ADMIN, file))[name]({}, {}, (r) => { reply = r; });
        assert.strictEqual(reply.success, '0');
        assert.deepStrictEqual(gatewayUrls, []);
        const source = fs.readFileSync(path.join(ADMIN, file + '.js'), 'utf8');
        assert.ok(!/EAA[A-Za-z0-9]{20}|appsecret_proof=|AC[0-9a-f]{32}|lesson21/.test(source), file);
    }
});

test('admin: getConfigValues refuses credentials and still reads ordinary settings', async () => {
    const getConfigValues = require(path.join(ADMIN, 'Common', 'getConfigValues'));
    const client = fakeClient(() => [{ configValue: 'v' }]);
    const read = (configKey) => new Promise((resolve) => getConfigValues.getConfigValues({ configKey }, client, resolve));
    assert.strictEqual((await read('razorpaykeysecret')).success, '0');
    assert.strictEqual((await read('loginKey')).success, '0');
    assert.strictEqual(client.queries.length, 0);
    assert.strictEqual((await read('adminStoreDigEmail')).result, 'v');
});

test('admin: responses never carry database error details', () => {
    const crypt = require(path.join(ADMIN, 'Common', 'encryptDecrypt'));
    const out = JSON.parse(JSON.parse(crypt.decryptData(crypt.encryptData({ success: '0', error: { sqlMessage: 'table x' }, sql: 'SELECT 1' }))));
    assert.deepStrictEqual(out, { success: '0' });
});

test('admin: no default password and no readable password copy', () => {
    for (const file of ['addStore.js', 'sellerRegistration.js']) {
        const source = fs.readFileSync(path.join(ADMIN, 'Admin', file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
        assert.ok(!source.includes('mystore@123'), file);
        assert.ok(/let userPassword = ''/.test(source), file);
    }
});
