'use strict';
// Pure access decisions. No I/O. policy.json holds the access class of every route; hooks.js blocks every
// request that breaks its rule.
const jwt = require('jsonwebtoken');
const policy = require('./policy.json');
// What the admin app (myyshoppAdminV18) may call, per backend. policy.json (buyer and system rules) is unchanged:
// these entries only matter for a WEB token that has an admin-app role.
const adminApp = require('./adminApp.json');

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const ROLE_GROUPS = {
    buyer: ['ROLE_BUYER'],
    seller: ['ROLE_SELLER', 'ROLE_STORE'],
    admin: ['ROLE_ADMIN', 'ROLE_MAPPING_ADMIN', 'ROLE_GROUP_CATEGORY_ADMIN'],
    delivery: ['ROLE_DELIVERY_BOY']
};
// The admin app's roles. Every role, admin included, may call a listed route only if its "allow" names it.
const ALLOW_GROUPS = {
    admin: ['ROLE_ADMIN'],
    mappingAdmin: ['ROLE_MAPPING_ADMIN'],
    seller: ['ROLE_SELLER'],
    store: ['ROLE_STORE'],
    ondc: ['ROLE_ONDC_ADMIN', 'ROLE_CUSTOMER_CARE'],
    groupAdmin: ['ROLE_GROUP_CATEGORY_ADMIN']
};
const ADMIN_APP_ROLES = Object.freeze([].concat(...Object.values(ALLOW_GROUPS)));
const groupOf = (role) => Object.keys(ALLOW_GROUPS).find((group) => ALLOW_GROUPS[group].indexOf(role) !== -1);
// Staff roles that policy.json counts as admin but that get nothing from it: they need to be named in adminApp.json.
const NAMED_ONLY = ['mappingAdmin', 'groupAdmin'];
const EMPTY = [undefined, null, '', 0, '0'];
const SITE_FIELDS = ['siteId', 'siteIdInSms', 'siteIdInForgot'];

// Field names (compared in lower case, at any depth) that say WHOSE data a request is about.
const GUEST_USER_KEYS = ['buyerid', 'userid', 'currentuserid', 'secuserid', 'buyeruserid'];
const GUEST_RECORD_KEYS = { saleorderid: 'order', buyerdeliveryaddressid: 'address' };
const SELLER_KEYS = { sellerid: 'sellerScope', storeid: 'storeScope', siteid: 'siteScope' };
const NOTHING = ['', '0', 'null', 'undefined'];
const MAX_NODES = 20000;
const isBlank = (value) => value === undefined || value === null || value === 0 || (typeof value === 'string' && NOTHING.indexOf(value) !== -1);

// Every non-blank value stored under one of the wanted keys, also inside nested objects and arrays
// (checkout requests are deeply nested). tooBig = could not be checked completely.
function findFields(event, wanted) {
    const found = [];
    const queue = [{ value: event, depth: 0 }];
    let nodes = 0;
    while (queue.length) {
        const item = queue.pop();
        for (const name of Object.keys(item.value)) {
            const value = item.value[name];
            if (++nodes > MAX_NODES) return { found: found, tooBig: true };
            const key = name.toLowerCase();
            if (wanted.indexOf(key) !== -1) {
                if (!isBlank(value)) found.push({ key: key, value: value });
            } else if (value !== null && typeof value === 'object') {
                if (item.depth >= 8) return { found: found, tooBig: true };
                queue.push({ value: value, depth: item.depth + 1 });
            }
        }
    }
    return { found: found, tooBig: false };
}
const isRecordId = (value) => (typeof value === 'string' || typeof value === 'number') && /^[1-9][0-9]{0,18}$/.test(String(value));

const myNested = {};
Object.keys(policy.my).forEach(function (key) {
    if (key.indexOf('/') !== -1) myNested[key.split('/')[0]] = true;
});

// Names are matched the way routing matches them:
//   MY:   first part of functionName ignoring case, second part exact, further parts ignored.
//   CART: the whole functionName, exact.
function lookup(app, functionName) {
    // The admin backend (/myshopp) routes by the exact functionName and has no buyer routes.
    if (app === 'admin') {
        const name = typeof functionName === 'string' ? functionName : '';
        return { key: name, rule: has(adminApp.admin, name) ? { access: 'admin', owner: [], adminApp: adminApp.admin[name] } : null };
    }
    const found = lookupPolicy(app, functionName);
    const extra = adminApp[app];
    if (!found.rule || !has(extra, found.key)) return found;
    return { key: found.key, rule: Object.assign({}, found.rule, { adminApp: extra[found.key] }) };
}

function lookupPolicy(app, functionName) {
    const table = policy[app];
    const raw = typeof functionName === 'string' ? functionName : '';
    if (app === 'cart') return { key: raw, rule: has(table, raw) ? table[raw] : null };
    const parts = raw.split('/');
    const first = parts[0].toLowerCase();
    const full = parts[1] ? first + '/' + parts[1] : first;
    if (has(table, full)) return { key: full, rule: table[full] };
    // A route with no sub-routes ignores the second part.
    if (!has(myNested, first) && has(table, first)) return { key: first, rule: table[first] };
    return { key: full, rule: null };
}

const isOpen = (rule) => !!rule && (rule.access === 'public' || rule.access === 'authFlow' || rule.access === 'system');

// A rule is complete only if its class is decided and, unless open or guest-safe, it says how ownership is checked.
// "owner": [] is an explicit, reviewed statement that no ownership check applies.
const isEnforceable = (rule) => isOpen(rule) || (!!rule && (rule.access === 'optional' || (rule.access !== 'undecided' && Array.isArray(rule.owner))));

function ownerValue(spec, event) {
    if (typeof spec === 'string') return event[spec];
    if (spec.field) return event[spec.field];
    // Mirrors the handler: the value comes from the request token's payload when a token is sent.
    // This is only the value being checked; identity always comes from the verified access token.
    if (event.token) {
        const decoded = jwt.decode(event.token);
        return decoded ? decoded[spec.payloadField] : undefined;
    }
    return event[spec.payloadField];
}

const deny = (status, code, reason) => ({ allowed: false, status: status, code: code, reason: reason });
const ALLOW = Object.freeze({ allowed: true });

const noToken = (auth) => deny(401, (auth && auth.code) || 'TOKEN_MISSING', 'no_valid_token');
const withResources = (resources) => (resources.length ? { allowed: true, resources: resources } : ALLOW);

// "optional": guests may call it. A valid token must be a buyer's. A request that names a user or a saved
// record needs that buyer's token.
function evaluateGuest(auth, event) {
    const scan = findFields(event, GUEST_USER_KEYS.concat(Object.keys(GUEST_RECORD_KEYS)));
    if (scan.tooBig) return deny(403, 'FORBIDDEN', 'request_too_complex');
    const identity = auth && auth.identity;
    if (identity && ROLE_GROUPS.buyer.indexOf(identity.role) === -1) return deny(403, 'FORBIDDEN', 'role_not_allowed');
    if (!scan.found.length) return ALLOW;
    if (!identity) return noToken(auth);
    const resources = [];
    for (const field of scan.found) {
        const record = GUEST_RECORD_KEYS[field.key];
        if (!isRecordId(field.value) || (!record && String(field.value) !== identity.userId)) return deny(403, 'FORBIDDEN', 'not_owner');
        if (record) resources.push({ type: record, id: String(field.value) });
    }
    return withResources(resources);
}

// A logged-in admin app user on a route whose "allow" names their role (checked by evaluate).
function evaluateAdminApp(entry, identity, event) {
    const seller = ROLE_GROUPS.seller.indexOf(identity.role) !== -1;
    const resources = [];
    if (seller) {
        // Every seller or store the request names must belong to this seller or store (checked in the database).
        const scan = findFields(event, ['sellerid', 'storeid']);
        if (scan.tooBig) return deny(403, 'FORBIDDEN', 'request_too_complex');
        for (const field of scan.found) {
            if (!isRecordId(field.value)) return deny(403, 'FORBIDDEN', 'not_owner');
            resources.push({ type: SELLER_KEYS[field.key], id: String(field.value) });
        }
    }
    for (const spec of entry.owner || []) {
        const value = ownerValue(spec, event);
        const plain = typeof value === 'string' || typeof value === 'number';
        if (!plain || (spec.resource ? !isRecordId(value) : String(value) !== identity.userId)) return deny(403, 'FORBIDDEN', 'not_owner');
        // a record check: sellers and stores must own it, platform and ONDC staff may open any
        if (spec.resource && seller) resources.push({ type: spec.resource, id: String(value) });
    }
    return wrongSite(identity, event) || withResources(resources);
}

function wrongSite(identity, event) {
    if (identity.siteId === null) return null;
    for (const field of SITE_FIELDS) {
        const value = event[field];
        if (value !== undefined && value !== null && value !== '' && String(value) !== identity.siteId) {
            return deny(403, 'FORBIDDEN', 'wrong_site');
        }
    }
    return null;
}

// auth = { identity } | { code: 'TOKEN_MISSING' | 'TOKEN_EXPIRED' | 'TOKEN_INVALID' }
function evaluate(rule, auth, event) {
    if (!rule) return deny(403, 'FORBIDDEN', 'unlisted_route');
    if (isOpen(rule) || rule.access === 'undecided') return ALLOW; // a bad token never breaks a public route
    const caller = auth && auth.identity;
    // A staff role must be named by a listed route. On an unlisted admin route only ROLE_ADMIN (and, as before,
    // roles policy.json refuses anyway) goes on to the policy.json checks below.
    const group = caller && groupOf(caller.role);
    if (group && (rule.adminApp ? rule.adminApp.allow.indexOf(group) === -1 : NAMED_ONLY.indexOf(group) !== -1)) {
        return deny(403, 'FORBIDDEN', 'role_not_allowed');
    }
    if (rule.adminApp && caller && caller.clientType === 'web' && ADMIN_APP_ROLES.indexOf(caller.role) !== -1) {
        return evaluateAdminApp(rule.adminApp, caller, event);
    }
    if (rule.access === 'optional') return evaluateGuest(auth, event);
    const identity = auth && auth.identity;
    if (!identity) return deny(401, (auth && auth.code) || 'TOKEN_MISSING', 'no_valid_token');
    if (has(ROLE_GROUPS, rule.access) && ROLE_GROUPS[rule.access].indexOf(identity.role) === -1) {
        return deny(403, 'FORBIDDEN', 'role_not_allowed');
    }
    const resources = [];
    if (rule.access === 'seller') {
        // Any seller, store or site the request names must belong to this seller or store (checked in the database).
        const scan = findFields(event, Object.keys(SELLER_KEYS));
        if (scan.tooBig) return deny(403, 'FORBIDDEN', 'request_too_complex');
        for (const field of scan.found) {
            if (!isRecordId(field.value)) return deny(403, 'FORBIDDEN', 'not_owner');
            resources.push({ type: SELLER_KEYS[field.key], id: String(field.value) });
        }
    }
    for (const spec of rule.owner || []) {
        const value = ownerValue(spec, event);
        // "optional" mirrors the handlers: these values mean "no existing record" / "field not sent".
        if (spec.optional && EMPTY.indexOf(value) !== -1) continue;
        // Must be present and a plain value: arrays/objects could be expanded by the SQL driver.
        const plain = typeof value === 'string' || typeof value === 'number';
        // Digits only for record ids: MySQL would read "5abc" as 5.
        if (!plain || (spec.resource ? !/^[1-9][0-9]{0,18}$/.test(String(value)) : String(value) !== identity.userId)) {
            return deny(403, 'FORBIDDEN', 'not_owner');
        }
        // adminAllowed: admin roles may read any record of this kind.
        if (spec.resource && !(spec.adminAllowed && ROLE_GROUPS.admin.indexOf(identity.role) !== -1)) {
            resources.push({ type: spec.resource, id: String(value) }); // checked in the database
        }
    }
    return wrongSite(identity, event) || withResources(resources);
}

module.exports = { lookup, evaluate, isOpen, isEnforceable, ADMIN_APP_ROLES };
