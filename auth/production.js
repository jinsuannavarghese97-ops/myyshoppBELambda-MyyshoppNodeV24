'use strict';
// Things that would otherwise need separate work in production: removing old rows (no scheduled job needed)
// and saying clearly in the logs when a required setting is missing.
const config = require('./config');
const log = require('./logger');

const CLEANUP_CHANCE = 0.01; // about 1 in 100 logins / OTP sends does a little cleanup
const BATCH = 500;

// Small, bounded deletes. Expired refresh rows are kept until their whole family expires (reuse detection).
const CLEANUP = [
    'DELETE FROM auth_refresh_session WHERE family_expires_at < UTC_TIMESTAMP() LIMIT ' + BATCH,
    'DELETE FROM auth_login_code WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY LIMIT ' + BATCH,
    'DELETE FROM auth_one_time WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY LIMIT ' + BATCH,
    'DELETE FROM auth_otp_guard WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY AND window_started_at < UTC_TIMESTAMP() - INTERVAL 1 DAY LIMIT ' + BATCH,
    'DELETE FROM auth_attempt WHERE window_started_at < UTC_TIMESTAMP() - INTERVAL 1 DAY LIMIT ' + BATCH
];

// Never fails the request that triggered it. A missing table (JWT tables not created yet) is ignored.
async function maybeCleanup(db, random = Math.random) {
    if (random() >= CLEANUP_CHANCE) return false;
    for (const sql of CLEANUP) {
        try { await db.query(sql); } catch (error) { log.warn('cleanup_failed', { error: error.message }); }
    }
    return true;
}

// Names of settings only - never values.
function settingProblems(app, env = process.env) {
    const problems = [];
    if (!env.AUTH_JWT_SECRET && !env.AUTH_JWT_SECRET_ARN) problems.push('AUTH_JWT_SECRET_ARN is not set');
    if (env.AUTH_JWT_SECRET && !env.AUTH_JWT_KID) problems.push('AUTH_JWT_KID is not set');
    // only meaningful inside Lambda; the local server always uses proxy mode
    if (env.AWS_LAMBDA_FUNCTION_NAME && String(env.AUTH_INTEGRATION || '').toLowerCase() !== 'proxy') {
        problems.push('AUTH_INTEGRATION is not "proxy": tokens in request headers cannot be read, so logged-in users will be rejected');
    }
    if (app === 'my' && !config.allowedOrigins().length) problems.push('AUTH_ALLOWED_ORIGINS is empty: browsers cannot open or refresh sessions');
    return problems;
}

const reported = {};
// Once per Lambda instance.
function reportSettingProblems(app) {
    if (reported[app]) return;
    reported[app] = true;
    settingProblems(app).forEach((problem) => log.error('configuration_problem', { app: app, reason: problem }));
}

module.exports = { maybeCleanup, settingProblems, reportSettingProblems, CLEANUP };
