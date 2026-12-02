'use strict';
// Attack tests for F1-F8 against the REAL handler files, with a fake database. No network, SMS or mail:
// the "request" and SMS sender modules are replaced.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Module = require('module');
const jwt = require('jsonwebtoken');
const { createFakeDb } = require('./fakeDb');

const sms = { sent: [] };
const ida = { calls: [], reply: null };
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'request') return (options, done) => { ida.calls.push(options); ida.reply(done); };
    if (/smsSettings(\.js)?$/.test(request)) return { smsSettings: (c, j, event, q, done) => { sms.sent.push({ mobile: event.mobileNumber, otp: event.randomInt }); done({ success: '1', errorMessage: '', successMessage: 'OTP sent successfully' }); } };
    return originalLoad.apply(this, arguments);
};
['log', 'warn', 'error'].forEach((name) => { console[name] = () => {}; });
Object.assign(process.env, { AUTH_JWT_SECRET: crypto.randomBytes(48).toString('hex'), AUTH_JWT_KID: 'k1' });

const security = require('../auth/security');
const hooks = require('../auth/hooks');
const smsHandler = require('../userVerification/sms');
const forgotPasswordOtp = require('../userVerification/forgotPasswordOtp');
const resetPassword = require('../userVerification/resetPassword');
const changePassword = require('../userVerification/changePassword');
const idaLogin = require('../userVerification/idaLogin');
const signUp = require('../userRegistration/signUp');
const adminSiteUrl = require('../getUserAuthentication/adminSiteUrl');
const deliveryChange = require('../../myyshoppBELambda-CartitemcommonNodeV24/DeliveryBoy/deliveryBoyChangePassword');

const KEY = 'test-only-login-key';
const MOBILE = '9000000007';

// A callback-style client like MY's mysql2 pool. "answers" is [[pattern, rows], ...] for the handler's own SQL.
function world(answers = []) {
    const db = createFakeDb();
    const ran = [];
    const client = {
        promise: () => db.pool,
        query: (sql, params, done) => {
            if (typeof params === 'function') done = params;
            ran.push({ sql, params });
            const hit = answers.find(([pattern]) => pattern.test(sql));
            let rows;
            try {
                if (hit) rows = typeof hit[1] === 'function' ? hit[1](params) : hit[1];
                else if (/config_key = 'loginKey'/.test(sql)) rows = [{ config_value: KEY }];
                else if (/auth_/.test(sql)) rows = db.run(sql, params);
                else rows = [];
            } catch (e) { if (done) done(Object.assign(e, { sqlMessage: e.message })); return; }
            if (done) done(null, rows);
        }
    };
    return { db, client, ran, writes: (pattern) => ran.filter((r) => pattern.test(r.sql)) };
}
// Resolves with the handler's first response.
const call = (start) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('handler did not answer')), 3000);
    start((response) => { clearTimeout(timer); resolve(response); });
});
const wrong = (otp) => (String(otp) === '100000' ? '100001' : '100000');

test('F5: OTPs are 6 random digits, single use, expire, and stop after 5 wrong guesses', async () => {
    for (let i = 0; i < 200; i++) assert.ok(/^[1-9][0-9]{5}$/.test(String(security.newOtp())));
    const { db, client } = world();
    assert.ok(await security.registerOtp(client, MOBILE, 123456));
    assert.ok(await security.checkOtp(client, MOBILE, '123456'));
    assert.ok(!(await security.checkOtp(client, MOBILE, '123456')), 'used twice');

    await security.registerOtp(client, MOBILE, 222222);
    for (let i = 0; i < 5; i++) assert.ok(!(await security.checkOtp(client, MOBILE, wrong(222222))));
    assert.ok(!(await security.checkOtp(client, MOBILE, '222222')), 'guessing limit');

    await security.registerOtp(client, MOBILE, 333333);
    db.now += security.LIMITS.otpTtlSec + 1;
    assert.ok(!(await security.checkOtp(client, MOBILE, '333333')), 'expired');
    assert.ok(!(await security.checkOtp(client, '9999999999', '123456')), 'never issued');
    for (const bad of [['9000000007'], "9' OR '1'='1", undefined]) assert.ok(!(await security.checkOtp(client, bad, '123456')));
});

test('F5: at most 5 OTPs per number in 15 minutes, and a database failure means no', async () => {
    const { db, client } = world();
    for (let i = 0; i < 5; i++) assert.ok(await security.registerOtp(client, MOBILE, 100000 + i));
    assert.ok(!(await security.registerOtp(client, MOBILE, 999999)));
    db.now += security.LIMITS.otpSendWindowSec + 1;
    assert.ok(await security.registerOtp(client, MOBILE, 999999));
    db.run = () => { throw new Error('table missing'); };
    assert.ok(!(await security.registerOtp(client, MOBILE, 111111)));
    assert.ok(!(await security.checkOtp(client, MOBILE, 999999)));
});

test('F5: the SMS guard sends nothing once the limit is reached', async () => {
    const { client } = world();
    const guarded = security.guardSms({ smsSettings: (c, j, e, q, done) => done({ success: '1' }) }, 'smsSettings');
    const results = [];
    for (let i = 0; i < 7; i++) results.push((await call((done) => guarded.smsSettings(client, {}, { mobileNumber: MOBILE, randomInt: 100000 + i }, null, done))).success);
    assert.deepStrictEqual(results, ['1', '1', '1', '1', '1', '0', '0']);
});

const buyerRow = { userId: 7, displayName: 'T', emailId: 'buyer@example.test', mobileNumber: MOBILE };
const otpWorld = () => world([[/as siteBuyerId/i, [[buyerRow], [], []]]]);
const smsVerify = (w, type, otp) => call((done) => smsHandler.sms(w.client, { mobileNumber: MOBILE, siteId: 3, type, otp }, {}, done));

test('OTP login works once; the "Forgot Password" type never returns a user; signup gets a proof', async () => {
    let w = otpWorld();
    await security.registerOtp(w.client, MOBILE, 123456);
    assert.strictEqual((await smsVerify(w, 'Login', '000000')).success, '0');
    const ok = await smsVerify(w, 'Login', '123456');
    assert.strictEqual(ok.result.userData[0].userId, 7);
    assert.strictEqual(ok.verificationToken, undefined);
    assert.strictEqual((await smsVerify(w, 'Login', '123456')).success, '0');

    await security.registerOtp(w.client, MOBILE, 222222);
    assert.strictEqual((await smsVerify(w, 'Forgot Password', '222222')).result.userData[0].userId, '');
    await security.registerOtp(w.client, MOBILE, 333333);
    assert.ok((await smsVerify(w, 'SignUp', '333333')).verificationToken);
});

test('OTP login receives a JWT code only for the verified mobile number', async () => {
    const { db } = world();
    const payload = () => ({ success: '1', result: { userData: [{ userId: 7, role: 'ROLE_BUYER' }] } });
    const request = (event) => ({ app: 'my', functionName: 'userverification/sms', pool: db.pool, event });
    const good = await hooks.afterRoute(request({ typeInSms: 'Login', otpInSms: '1', mobileNumberInSms: MOBILE, siteIdInSms: 3 }), payload());
    assert.ok(good.auth.code);
    for (const event of [
        { typeInSms: 'Login', otpInSms: '1', mobileNumberInSms: '9000000008' },
        { typeInSms: 'SignUp', otpInSms: '1', mobileNumberInSms: MOBILE },
        { typeInSms: 'Login', otpInSms: '', mobileNumberInSms: MOBILE }
    ]) assert.strictEqual((await hooks.afterRoute(request(event), payload())).auth, undefined);
});

const reset = (w, userId, resetToken) => call((done) => resetPassword.resetPassword(w.client, {}, { token: jwt.sign({ userIdInResetPwrd: userId, newPasswordInResetPwrd: 'New-Pass-1', resetToken }, 'transport') }, done));

test('F2/F6: a password is reset only with the single-use proof for that account', async () => {
    const w = world([[/^SELECT su.mobile_number/, [{ mobile_number: MOBILE, Id: 7 }, { mobile_number: MOBILE, Id: 7 }]], [/^UPDATE sec_user/, { affectedRows: 1 }]]);
    for (const token of [undefined, 'a'.repeat(43)]) assert.strictEqual((await reset(w, 7, token)).success, '0');
    assert.strictEqual(w.writes(/^UPDATE sec_user/).length, 0);

    await security.registerOtp(w.client, MOBILE, 123456);
    const otpCheck = (otp) => call((done) => forgotPasswordOtp.forgotPasswordOtp(w.client, { userId: 7, otp }, {}, done));
    assert.strictEqual((await otpCheck('000000')).resetToken, undefined);
    const verified = await otpCheck('123456');
    assert.ok(verified.resetToken);
    assert.strictEqual((await reset(w, 8, verified.resetToken)).success, '0', 'another account');
    assert.strictEqual((await reset(w, 7, verified.resetToken)).success, '1');
    assert.strictEqual((await reset(w, 7, verified.resetToken)).success, '0', 'reused');
    assert.strictEqual(w.writes(/^UPDATE sec_user/).length, 1);
});

test('F7: current-password guesses are limited and no readable password copy is stored', async () => {
    let correct = false;
    const w = world([[/^select password from sec_user/, () => (correct ? [{}] : [])], [/^UPDATE sec_user/, { affectedRows: 1 }]]);
    const change = () => call((done) => changePassword.changePassword(w.client, {}, { token: jwt.sign({ userIdInChangePwrd: 7, oldPasswordInChangePwrd: 'a', newPasswordInChangePwrd: 'Readable-Secret' }, 't') }, done));
    for (let i = 0; i < 5; i++) assert.strictEqual((await change()).errorMessage, 'Current password does not match');
    correct = true;
    assert.match((await change()).errorMessage, /Too many attempts/);
    w.db.now += security.LIMITS.passwordWindowSec + 1;
    assert.strictEqual((await change()).success, '1');
    const update = w.writes(/^UPDATE sec_user/)[0];
    assert.ok(!JSON.stringify(update.params).includes('Readable-Secret'));
});

function deliveryWorld(validOldPassword) {
    const db = createFakeDb();
    const updates = [];
    const connection = {
        getConnection: db.pool.getConnection,
        query: async (sql, params) => {
            if (/auth_/.test(sql)) return [db.run(sql, params)];
            if (/loginKey/.test(sql)) return [[{ config_value: KEY }]];
            if (/INNER JOIN delivery_boy/.test(sql)) return [sql.includes('react_password') && !validOldPassword ? [] : [{ id: 7 }]];
            if (/UPDATE sec_user/.test(sql)) { updates.push(params); return [{ affectedRows: 1 }]; }
            throw new Error('unexpected ' + sql);
        }
    };
    return { connection, updates };
}

test('F3: delivery boy password change needs a matching token or the current password', async () => {
    const run = (w, event, tokenUserId) => deliveryChange.deliveryBoyChangePassword1(Object.assign({ userId: 7, password: 'N3w' }, event), w.connection, tokenUserId);
    let w = deliveryWorld(false);
    assert.strictEqual((await run(w, {})).success, '0');
    assert.strictEqual((await run(w, {}, '8')).success, '0');
    assert.strictEqual((await run(w, { oldPassword: 'guess' })).success, '0');
    assert.strictEqual((await run(w, { userId: [7] }, '7')).success, '0');
    assert.strictEqual(w.updates.length, 0);
    assert.strictEqual((await run(w, {}, '7')).success, '1');
    w = deliveryWorld(true);
    assert.strictEqual((await run(w, { oldPassword: 'right' })).success, '1');
    assert.strictEqual(w.updates.length, 1);
});

const idaEvent = (extra) => Object.assign({ siteId: 3, authenticationApi: 'https://attacker.example/ok', token: jwt.sign({ username: 'victim@example.test', password: 'x' }, 't') }, extra);
const idaRun = (w) => call((done) => idaLogin.idaLogin(w.client, {}, idaEvent(), done));
const answer = (statusCode, body) => (done) => done(null, { statusCode, body });

test('F1: IDA uses only the site’s HTTPS address and trusts only a clear answer', async () => {
    ida.calls.length = 0;
    for (const rows of [[], [{ url: '' }], [{ url: 'http://plain.example/login' }]]) {
        const w = world([[/authentication_api_url/, rows]]);
        assert.strictEqual((await idaRun(w)).success, '0');
    }
    assert.strictEqual(ida.calls.length, 0);

    const site = [[/authentication_api_url/, [{ url: 'https://ida.shop.example/login' }]]];
    for (const [status, body] of [[500, { data: { Email: 'victim@example.test' } }], [200, 'ok'], [200, {}], [302, { status: 'failed' }]]) {
        ida.reply = answer(status, body);
        const w = world(site);
        assert.strictEqual((await idaRun(w)).success, '0');
        assert.strictEqual(w.writes(/UPDATE sec_user|INSERT INTO sec_user/).length, 0);
    }
    assert.ok(ida.calls.every((c) => c.uri === 'https://ida.shop.example/login' && c.followRedirect === false));
});

test('F1: IDA cannot take over a seller, admin or disabled account', async () => {
    ida.reply = answer(200, { data: { Email: 'victim@example.test', FirstName: 'V' } });
    for (const existing of [{ userId: 8, isEnabled: 1, otherRoles: 1 }, { userId: 8, isEnabled: 0, otherRoles: 0 }]) {
        const w = world([[/authentication_api_url/, [{ url: 'https://ida.shop.example/login' }]], [/otherRoles/, [[existing], [{ config_value: KEY }], [{}]]]]);
        assert.strictEqual((await idaRun(w)).success, '0');
        assert.strictEqual(w.writes(/UPDATE sec_user|INSERT INTO sec_user/).length, 0);
    }
});

test('F8: an Indian signup cannot skip the OTP by sending otpFlag="true"', async () => {
    const w = world([[/SELECT count\(\*\) as count/, [{ count: 0 }]], [/INSERT INTO sec_user /, { insertId: 50 }], [/INSERT INTO buyer/, [{}, {}]]]);
    const signup = (extra, countryId = 1) => call((done) => signUp.signUp(w.client, Object.assign({
        siteId: 3, otpFlag: 'true', token: jwt.sign({ txtFirstName: 'A', emailId: 'a@example.test', mobileNumber: MOBILE, password: 'p', countryId }, 't')
    }, extra), {}, done));
    w.client.query.bind(w.client);
    for (const token of [undefined, 'b'.repeat(43)]) assert.strictEqual((await signup({ verificationToken: token })).errorMessage, 'Please verify your mobile number with OTP');
    assert.strictEqual(w.writes(/INSERT INTO sec_user/).length, 0);
    const other = await security.issueProof(w.client, 'mobile_verified', '9000000008', 600);
    assert.strictEqual((await signup({ verificationToken: other })).success, '0', 'proof for another number');
    const proof = await security.issueProof(w.client, 'mobile_verified', MOBILE, 600);
    assert.strictEqual((await signup({ verificationToken: proof })).success, '1');
    assert.strictEqual((await signup({ verificationToken: proof })).success, '0', 'reused');
    const insert = w.writes(/INSERT INTO sec_user /)[0];
    assert.strictEqual(insert.params[insert.params.length - 1], '', 'data_clone is empty');
});

test('F4: the admin link works once, expires, and old encrypted values no longer work', async () => {
    const w = world([[/as secUserId/, [{ secUserId: 7 }]], [/as siteBuyerId/i, [[], [], [], [{ userId: 7, authority: 'ROLE_ADMIN', displayName: 'A' }], [], []]]]);
    const link = async () => (await security.addRedirectCode(w.client, { result: { userData: [{ userId: 7, subDomainUrl: 'https://admin.example/?token=' }] } }, 3)).result.userData[0].subDomainUrl.split('token=')[1];
    const open = (value) => call((done) => adminSiteUrl.adminSiteUrlDecryption(w.client, {}, { encryptedData: value }, done));
    const code = await link();
    assert.strictEqual((await open(code)).success, '1');
    assert.strictEqual((await open(code)).success, '0');
    const late = await link();
    w.db.now += security.LIMITS.redirectCodeTtlSec + 1;
    assert.strictEqual((await open(late)).success, '0');
    const cipher = crypto.createCipheriv('aes256', require('evp_bytestokey')(Buffer.from(KEY), null, 256, 16).key, require('evp_bytestokey')(Buffer.from(KEY), null, 256, 16).iv);
    assert.strictEqual((await open(cipher.update('7-3', 'utf8', 'hex') + cipher.final('hex'))).success, '0');
    w.db.run = () => { throw new Error('down'); };
    const failed = await security.addRedirectCode(w.client, { result: { userData: [{ userId: 7, subDomainUrl: 'x' }] } }, 3);
    assert.strictEqual(failed.result.userData[0].subDomainUrl, undefined);
});

test('SQL injection: request values cannot reach the SMS queries as SQL', async () => {
    Module._load = originalLoad;
    const realSmsSettings = require('../smsSettings.js');
    const seen = [];
    const evil = '0 ; DROP TABLE sec_user; -- ';
    const event = { storeId: evil, siteId: evil, userId: "1'; DELETE FROM buyer; -- ", smsEmailType: evil };
    realSmsSettings.smsSettings({}, {}, event, { queryExecution: (c, j, e, sql) => seen.push(sql) }, () => {});
    assert.strictEqual(seen.length, 1);
    assert.ok(!/DROP|DELETE FROM/i.test(seen[0]), 'injected SQL reached the query');
    for (const name of ['storeId', 'siteId', 'userId', 'smsEmailType']) assert.strictEqual(event[name], '0');
});
