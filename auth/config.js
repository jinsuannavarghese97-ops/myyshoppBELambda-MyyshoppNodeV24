'use strict';
// Auth settings, read from environment variables on each use. JWT and the access rules are always on:
// there is no setting that turns them off. This folder is identical in both backends (see auth-tests).

const SETTINGS = Object.freeze({
    issuer: 'myyshopp-auth',
    audience: 'myyshopp-api',
    accessTtlSec: 15 * 60,
    refreshTtlSec: 7 * 24 * 60 * 60,
    familyTtlSec: 30 * 24 * 60 * 60,
    rotationGraceSec: 10,
    loginCodeTtlSec: 60,
    minSecretBytes: 32,
    secretCacheMs: 5 * 60 * 1000,
    issueTimeoutMs: 3000
});

const cookieName = () => process.env.AUTH_COOKIE_NAME || 'msn_rt';
// The public path of the auth routes as the browser sees it. Set AUTH_COOKIE_PATH only when something in front
// of API Gateway adds a prefix (for example CloudFront "/api"). Otherwise it is taken from API Gateway, which
// includes the stage ("/PROD_TOKEN/auth"). publicPath comes from the gateway, not from the client's headers.
function cookiePath(publicPath) {
    if (process.env.AUTH_COOKIE_PATH) return process.env.AUTH_COOKIE_PATH;
    const match = /^((?:\/[A-Za-z0-9._$-]+)*\/auth)\/(?:session|refresh|logout)\/?$/.exec(String(publicPath || ''));
    return match ? match[1] : '/auth';
}
// "Lax" (default) needs the website and API on the same site. "None" is for a website calling an API on another
// site (for example an amazonaws.com address): the cookie is then Partitioned, and some browsers may still block
// it. The Origin allow-list and the required header still protect the auth routes.
const cookieSameSite = () => (String(process.env.AUTH_COOKIE_SAMESITE || '').trim().toLowerCase() === 'none' ? 'None; Partitioned' : 'Lax');

const list = (value) => String(value || '').split(',').map((v) => v.trim()).filter(Boolean);
// Exact origins only (scheme://host[:port]). "*" is deliberately not supported.
const allowedOrigins = () => list(process.env.AUTH_ALLOWED_ORIGINS);

let cached = null; // { at, source, keys }

function toKeys(values) {
    const keys = [];
    [[values.kid, values.secret], [values.previousKid, values.previousSecret]].forEach(function (pair) {
        const kid = pair[0];
        const secret = pair[1];
        if (!kid && !secret) return;
        if (!kid || !secret || Buffer.byteLength(secret) < SETTINGS.minSecretBytes) {
            throw new Error('Auth signing key is incomplete or shorter than ' + SETTINGS.minSecretBytes + ' bytes');
        }
        keys.push({ kid: String(kid), secret: String(secret) });
    });
    if (!keys.length) throw new Error('Auth signing key is not configured');
    return keys; // keys[0] signs; all of them verify (rotation)
}

async function fetchSecretJson(arn) {
    const sdk = require('@aws-sdk/client-secrets-manager');
    const client = new sdk.SecretsManagerClient({ region: process.env.AWS_REGION });
    const data = await client.send(new sdk.GetSecretValueCommand({ SecretId: arn }));
    return JSON.parse(data.SecretString);
}

// Local: AUTH_JWT_SECRET + AUTH_JWT_KID (and optionally AUTH_JWT_PREVIOUS_SECRET + AUTH_JWT_PREVIOUS_KID).
// AWS:   AUTH_JWT_SECRET_ARN -> secret JSON {"kid","secret","previousKid","previousSecret"}.
async function getKeys() {
    if (process.env.AUTH_JWT_SECRET) {
        return toKeys({
            kid: process.env.AUTH_JWT_KID,
            secret: process.env.AUTH_JWT_SECRET,
            previousKid: process.env.AUTH_JWT_PREVIOUS_KID,
            previousSecret: process.env.AUTH_JWT_PREVIOUS_SECRET
        });
    }
    const arn = process.env.AUTH_JWT_SECRET_ARN;
    if (!arn) throw new Error('Auth signing key is not configured');
    if (cached && cached.source === arn && Date.now() - cached.at < SETTINGS.secretCacheMs) return cached.keys;
    const keys = toKeys(await fetchSecretJson(arn));
    cached = { at: Date.now(), source: arn, keys: keys };
    return keys;
}

module.exports = { SETTINGS, cookieName, cookiePath, cookieSameSite, allowedOrigins, getKeys };
