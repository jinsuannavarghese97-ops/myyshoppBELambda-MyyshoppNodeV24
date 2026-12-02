'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { SETTINGS, getKeys } = require('./config');

const ALGORITHM = 'HS256';

const randomToken = () => crypto.randomBytes(32).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const newFamilyId = () => crypto.randomUUID();

async function signAccessToken(identity, sessionId) {
    const key = (await getKeys())[0];
    const claims = { typ: 'access', role: identity.role, clientType: identity.clientType, sid: sessionId };
    if (identity.siteId !== null && identity.siteId !== undefined) claims.siteId = String(identity.siteId);
    return jwt.sign(claims, key.secret, {
        algorithm: ALGORITHM,
        expiresIn: SETTINGS.accessTtlSec,
        issuer: SETTINGS.issuer,
        audience: SETTINGS.audience,
        subject: String(identity.userId),
        keyid: key.kid
    });
}

const failure = (code) => ({ ok: false, code: code });

// Never throws for a bad token. Throws only when the signing keys cannot be loaded.
// The legacy tokens signed with "loginKey" fail here: other key, no kid, issuer or audience.
async function verifyAccessToken(token) {
    const keys = await getKeys();
    let header;
    try {
        // decode() is used ONLY to choose which key to verify with; nothing is trusted from it.
        const decoded = jwt.decode(token, { complete: true });
        header = decoded && decoded.header;
    } catch (e) {
        header = null;
    }
    const key = header && keys.filter((k) => k.kid === header.kid)[0];
    if (!key) return failure('TOKEN_INVALID');
    try {
        const claims = jwt.verify(token, key.secret, {
            algorithms: [ALGORITHM],
            issuer: SETTINGS.issuer,
            audience: SETTINGS.audience
        });
        if (claims.typ !== 'access' || !claims.sub || !claims.exp || !claims.sid || !claims.role) return failure('TOKEN_INVALID');
        return {
            ok: true,
            identity: {
                userId: String(claims.sub),
                role: claims.role,
                siteId: claims.siteId === undefined ? null : String(claims.siteId),
                clientType: claims.clientType,
                sessionId: claims.sid
            }
        };
    } catch (e) {
        return failure(e && e.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID');
    }
}

module.exports = { randomToken, sha256, newFamilyId, signAccessToken, verifyAccessToken };
