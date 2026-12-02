'use strict';
// Rejects request values that cannot be legitimate and would reach SQL that is still built as text.
// This is containment, NOT a replacement for parameterized queries.
//   REQUEST_GUARD = enforce (default, also for unknown values) | observe (log only) | off
const log = require('./logger');

const MAX_DEPTH = 20;
const MAX_NODES = 50000;

// Fields such as storeId, siteIdInSms, brandIds, storeIdArray, offset.
const ID_KEY = /(Id|Ids|ID|IDs|_id|_ids|IdArray|IdIn[A-Z][A-Za-z]*)$|^ids?$/;
// Names that end like an ID but carry other formats.
const NOT_AN_ID = /mail|encrypt|token|device|session|secret|merchantTransactionId/i;
const ID_PART = /^[A-Za-z0-9_.:-]*$/;
const NUMBER_KEY = /^(offset|offset1|offset2|max|limit)$/;
const NUMBER_VALUE = /^(-?\d*(\.\d+)?|null|undefined|NaN)$/;
const TIMEZONE_VALUE = /^[A-Za-z0-9_+\-/: ]{0,64}$/;
// Passwords may contain anything.
const FREE_TEXT_EXEMPT = /pass(word|wd)?|pwd/i;

// Narrow on purpose: ordinary names, addresses and product descriptions must not match.
const SQL_ATTACK = [
    /\bunion\b(\s|\/\*.*?\*\/|\()+(all(\s|\/\*.*?\*\/)+|distinct(\s|\/\*.*?\*\/)+)?select\b/i,
    /;\s*(drop|truncate|alter|create|grant|revoke)\s+(table|database|schema|user|view|procedure|all)\b/i,
    /;\s*(delete\s+from|insert\s+into|update\s+[`\w.]+\s+set)\b/i,
    /\b(sleep|benchmark)\s*\(\s*\d+(\.\d+)?\s*[,)]/i,
    /\binformation_schema\b/i,
    /\bload_file\s*\(/i,
    /\binto\s+(out|dump)file\b/i,
    /['"]\s*\)?\s*(or|and|\|\||&&)\s+\(?\s*(['"]?)(\w*)\2\s*=\s*['"]?\3(?!\w)/i
];

function mode() {
    const value = String(process.env.REQUEST_GUARD || '').trim().toLowerCase();
    return value === 'off' || value === 'observe' ? value : 'enforce';
}

function checkScalar(key, value) {
    if (typeof value !== 'string') return null;
    if (ID_KEY.test(key) && !NOT_AN_ID.test(key)) {
        const valid = value.indexOf('--') === -1 && value.split(',').every((part) => ID_PART.test(part.trim()));
        if (!valid) return 'invalid_id';
    }
    if (NUMBER_KEY.test(key) && !NUMBER_VALUE.test(value.trim())) return 'invalid_number';
    if (key === 'timeZone' && !TIMEZONE_VALUE.test(value)) return 'invalid_timezone';
    if (!FREE_TEXT_EXEMPT.test(key) && SQL_ATTACK.some((pattern) => pattern.test(value))) return 'sql_pattern';
    return null;
}

// Some handlers read their input with jwt.decode(event.token), so those values are checked too.
// The signature is irrelevant here: this only inspects what the handler is about to use.
function tokenPayload(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
        return payload && typeof payload === 'object' ? payload : null;
    } catch (e) {
        return null;
    }
}

// Returns null, or { field, rule } for the first problem. Never returns the value.
function inspect(event) {
    let nodes = 0;
    function walk(value, key, depth) {
        nodes += 1;
        if (depth > MAX_DEPTH || nodes > MAX_NODES) return { field: key, rule: 'too_complex' };
        if (value === null || typeof value !== 'object') {
            const rule = checkScalar(key, value);
            return rule ? { field: key, rule: rule } : null;
        }
        // Array items are checked under the array's own name.
        const entries = Array.isArray(value) ? value.map((item) => [key, item]) : Object.entries(value);
        for (const [childKey, child] of entries) {
            // Object keys also reach SQL in a few places.
            if (SQL_ATTACK.some((pattern) => pattern.test(childKey))) return { field: key, rule: 'sql_pattern' };
            const found = walk(child, childKey, depth + 1);
            if (found) return found;
        }
        return null;
    }
    const direct = walk(event, '', 0);
    if (direct) return direct;
    const decoded = tokenPayload(event && event.token);
    return decoded ? walk(decoded, '', 0) : null;
}

// true = stop the request.
function shouldReject(app, event) {
    const current = mode();
    if (current === 'off') return false;
    const found = inspect(event);
    if (!found) return false;
    log.warn(current === 'enforce' ? 'request_rejected' : 'request_would_reject', {
        app: app, mode: current, field: String(found.field).slice(0, 60), reason: found.rule,
        operation: event && typeof event.functionName === 'string' ? event.functionName.slice(0, 80) : ''
    });
    return current === 'enforce';
}

const rejectionPayload = () => ({ success: '0', result: [], errorMessage: 'Invalid request', successMessage: '' });

module.exports = { inspect, shouldReject, rejectionPayload, mode };
