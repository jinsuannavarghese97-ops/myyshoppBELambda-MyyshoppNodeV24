'use strict';
// Request guard, safe SQL literals, safe responses and logs, login limit and payment checks.
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');

const guard = require('../auth/requestGuard');
const sqlSafe = require('../auth/sqlSafe');
const responseSafe = require('../auth/responseSafe');
const safeLogging = require('../auth/safeLogging');
const throttle = require('../auth/loginThrottle');
const CART = '../../myyshoppBELambda-CartitemcommonNodeV24/';
const payments = require(CART + 'paymentChecks');
const phonePayStatus = require(CART + 'phonePayStatus');

const blocked = (event) => guard.inspect(event) !== null;

test('guard: injection through ID, number and time zone fields is rejected', () => {
    for (const event of [
        { storeId: '1 or 1=1' }, { storeId: '1;drop table sale' }, { siteId: "1' --" }, { buyerId: '1)) union (select 1' },
        { brandIds: '1,2) or (1=1' }, { grocery: [{ selectedProduct: [{ storeId: '5 or true' }] }] },
        { storeIdArray: ['1', '2 or 1'] }, { siteIdInSms: '1 or 1' }, { offset: '0;select 1' }, { timeZone: "+05:30')" }
    ]) assert.ok(blocked(event), JSON.stringify(event));
});

test('guard: injection patterns in text fields are rejected, also inside event.token', () => {
    for (const value of ["x' union select password from sec_user #", "a'; delete from sale; #", "' or '1'='1", "1' OR 1=1 #",
        "x' and sleep(5) #", "x' union/**/select 1", 'select * from information_schema.tables']) {
        assert.ok(blocked({ searchText: value }), value);
    }
    assert.ok(blocked({ token: jwt.sign({ userIdInChangePwrd: '1 or 1=1' }, 'x') }));
});

test('guard: ordinary shop data is accepted', () => {
    for (const event of [
        { storeId: 12, siteId: '40', brandIds: '1,2,3,', cityId: '', locationId: 'null', userId: 'undefined', sizeId: null },
        { emailId: "o'brien+shop@example.com", googleClientId: '123-abc.apps.googleusercontent.com' },
        { merchantTransactionId: 'MER-A&B(Store)-12-1700000000000', encryptedorderId: 'U2Fsd+GVk/X1==' },
        { razorPayDetails: [{ id: 'pay_N8fJ2kd93Lm', paymentId: 55 }], stripeId: '91' },
        { searchText: "Kellogg's corn flakes", comments: 'Leave it at the gate; call me or text me', itemName: 'Union Jack T-shirt (select size)' },
        { description: "Men's & women's wear. Drop us a mail! Sleep (8 hours) well", offset: '0', max: '10', timeZone: 'Asia/Kolkata' },
        { password: "' or '1'='1", timeZone: '-330', maxPrice: '500.50' }
    ]) assert.deepStrictEqual(guard.inspect(event), null, JSON.stringify(event));
});

test('guard: REQUEST_GUARD can be set to observe or off; unknown values enforce', () => {
    const warn = console.warn;
    const lines = [];
    console.warn = (line) => lines.push(line);
    try {
        const attack = { storeId: '1 or 1=1' };
        process.env.REQUEST_GUARD = 'off';
        assert.strictEqual(guard.shouldReject('my', attack), false);
        process.env.REQUEST_GUARD = 'observe';
        assert.strictEqual(guard.shouldReject('my', attack), false);
        process.env.REQUEST_GUARD = 'typo';
        assert.strictEqual(guard.shouldReject('my', attack), true);
        assert.ok(lines.length === 2 && !lines.join('').includes('1 or 1=1'), 'the value is never logged');
    } finally {
        console.warn = warn;
        delete process.env.REQUEST_GUARD;
    }
});

test('error_log values are escaped and secrets are masked', () => {
    const literal = sqlSafe.eventLiteral({ name: "x'); delete from sale; -- ", slash: "\\'", password: 'hunter2' });
    assert.ok(literal.startsWith("'") && literal.endsWith("'"));
    assert.ok(!/(^|[^\\])'/.test(literal.slice(1, -1)), 'no unescaped quote inside the literal');
    assert.ok(!literal.includes('hunter2'));
});

test('responses carry no database error details', () => {
    const sent = JSON.parse(JSON.stringify({ success: '0', errorMessage: 'Something went wrong.', e: { code: 'ER', table: 't' },
        result: { sqlMessage: 'x', sql: 'select 1', stack: 's', name: 'kept' } }, responseSafe));
    assert.deepStrictEqual(sent, { success: '0', errorMessage: 'Something went wrong.', result: { name: 'kept' } });
});

test('logged objects are masked and the originals are unchanged', () => {
    const seen = [];
    const sink = { log: (...args) => seen.push(args), info() {}, warn() {}, error() {}, debug() {} };
    safeLogging.install(sink);
    const original = { userName: 'a', password: 'p', otp: '1', razorPayDetails: [{ cvv: '123' }] };
    const failure = new Error('kept');
    sink.log('request', original, failure);
    assert.deepStrictEqual(seen[0][1], { userName: 'a', password: '[REDACTED]', otp: '[REDACTED]', razorPayDetails: [{ cvv: '[REDACTED]' }] });
    assert.strictEqual(seen[0][2], failure);
    assert.strictEqual(original.password, 'p');
});

function attemptsPool(fail) {
    const rows = {};
    return {
        query: async (sql, params) => {
            if (fail) throw new Error('table does not exist');
            if (sql.startsWith('INSERT')) rows[params[0]] = (rows[params[0]] || 0) + 1;
            if (sql.startsWith('DELETE')) delete rows[params[0]];
            return [sql.startsWith('SELECT') ? [{ attempts: rows[params[0]] }] : {}];
        }
    };
}

test('login limit: blocks after the limit, clears after success, fails open', async () => {
    const warn = console.warn;
    const error = console.error;
    console.warn = console.error = () => {};
    try {
        const pool = attemptsPool(false);
        const key = throttle.keyFor('user', { token: jwt.sign({ username: ' Buyer@Example.test ' }, 'x') });
        assert.strictEqual(key, throttle.keyFor('user', { username: 'buyer@example.test' }));
        assert.ok(key.length <= 64 && !key.includes('buyer'));
        for (let i = 0; i < throttle.MAX_ATTEMPTS; i++) assert.strictEqual(await throttle.allow(pool, key), true);
        assert.strictEqual(await throttle.allow(pool, key), false);
        await throttle.clear(pool, key);
        assert.strictEqual(await throttle.allow(pool, key), true);
        assert.strictEqual(await throttle.allow(attemptsPool(true), key), true);
        assert.strictEqual(throttle.isLoggedIn({ success: '1', result: { userData: [{ userId: 7 }] } }), true);
        assert.strictEqual(throttle.isLoggedIn({ success: '1', result: { userData: [{ userId: '' }] } }), false);
    } finally {
        console.warn = warn;
        console.error = error;
    }
});

const db = (answers) => ({ execute: async (sql) => [answers.find(([p]) => p.test(sql))[1]] });

test('payments: unpaid or reused Stripe sessions and bad Razorpay ids are refused', async () => {
    const unused = db([[/stripe_payment_details/, []]]);
    await assert.rejects(payments.assertStripeSessionPaid(unused, { id: 'cs_1', payment_status: 'unpaid' }), /not paid/);
    await assert.rejects(payments.assertStripeSessionPaid(db([[/stripe_payment_details/, [{ session_id: 'cs_1' }]]]), { id: 'cs_1', payment_status: 'paid' }), /already used/);
    await payments.assertStripeSessionPaid(unused, { id: 'cs_1', payment_status: 'paid' });
    assert.throws(() => payments.assertRazorpayPaymentId('pay_1234/../../orders'));
    payments.assertRazorpayPaymentId('pay_N8fJ2kd93Lm');
});

test('payments: an underpayment is logged, and refused when enforced', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
        const sale = db([[/gross_amount FROM sale/, [{ gross_amount: '499.50' }]]]);
        assert.strictEqual(await payments.checkAmount(sale, 1, 49950, 'razorpay'), true);
        assert.strictEqual(await payments.checkAmount(sale, 1, 100, 'razorpay'), false);
        process.env.PAYMENT_AMOUNT_CHECK = 'enforce';
        await assert.rejects(payments.checkAmount(sale, 1, 100, 'razorpay'), /does not match/);
        await assert.rejects(payments.checkAmount(sale, 1, undefined, 'razorpay'), /does not match/);
    } finally {
        console.warn = warn;
        delete process.env.PAYMENT_AMOUNT_CHECK;
    }
});

test('payments: a crafted PhonePe transaction id never reaches SQL or the gateway', async () => {
    let queries = 0;
    const result = await phonePayStatus.phonePayStatus({}, { merchantTransactionId: "MER-a-1 or 1=1-'" }, { execute: async () => { queries++; return [[]]; } });
    assert.strictEqual(result.success, '0');
    assert.strictEqual(queries, 0);
    assert.strictEqual(result.errorMessage, 'Payment Failed2');
});

test('no handler concatenates the raw request into SQL for error_log', () => {
    const fs = require('fs');
    const path = require('path');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory()
        ? (d.name === 'node_modules' || d.name.startsWith('.') || d.name.startsWith('auth-') ? [] : walk(path.join(dir, d.name)))
        : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []);
    const offenders = [path.join(__dirname, '..'), path.join(__dirname, CART)].flatMap(walk).filter((file) =>
        fs.readFileSync(file, 'utf8').split(/\r?\n/).some((line) => !line.trim().startsWith('//') && /["']\s*\+\s*JSON\.stringify\(\s*(event|jsonObj)\s*\)/.test(line)));
    assert.deepStrictEqual(offenders, []);
});
