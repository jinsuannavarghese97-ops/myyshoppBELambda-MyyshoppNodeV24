'use strict';
// In-memory stand-in for exactly the SQL statements auth/sessions.js and the password login run.
// It checks the module's LOGIC; it does not prove the SQL is valid on a real MySQL server.

function createFakeDb() {
    const db = {
        now: 1000000,
        users: [{ id: 7, email: 'buyer@example.test', mobile: '9000000007', enabled: true, roles: ['ROLE_BUYER'] },
            { id: 20, email: 'seller@example.test', mobile: '9000000020', enabled: true, roles: ['ROLE_SELLER'] },
            { id: 21, email: 'store@example.test', mobile: '9000000021', enabled: true, roles: ['ROLE_STORE'] },
            { id: 22, email: 'rider@example.test', mobile: '9000000022', enabled: true, roles: ['ROLE_DELIVERY_BOY'] },
            { id: 23, email: 'admin@example.test', mobile: '9000000023', enabled: true, roles: ['ROLE_ADMIN'] },
            { id: 8, email: 'other@example.test', mobile: '9000000008', enabled: true, roles: ['ROLE_SELLER'] }],
        sessions: [],
        codes: [],
        statements: [],
        otp: {},
        oneTime: [],
        attempts: {},
        owners: { order: { 501: 7, 502: 8 }, address: { 601: 7, 602: 8 }, wishlist: { 701: 7, 702: 8 } },
        failAuthTables: false,
        nextId: 1
    };
    const user = (id) => db.users.find((u) => String(u.id) === String(id) && u.enabled);
    const sessionView = (s) => ({
        id: s.id, familyId: s.familyId, userId: s.userId, role: s.role, roleVerified: s.roleVerified, siteId: s.siteId,
        clientType: s.clientType, replacedById: s.replacedById, isRevoked: s.revokedAt === null ? 0 : 1,
        isRotated: s.rotatedAt === null ? 0 : 1, rotatedAge: s.rotatedAt === null ? null : db.now - s.rotatedAt,
        isExpired: s.expiresAt <= db.now || s.familyExpiresAt <= db.now ? 1 : 0
    });

    db.run = function (sql, params) {
        db.statements.push({ sql: sql, params: params });
        if (db.failAuthTables && /auth_(refresh_session|login_code)/.test(sql)) throw new Error('table does not exist');
        let m;
        if (sql.startsWith('SELECT 1 AS ok FROM auth_refresh_session AS a')) {
            const active = db.sessions.some((s) => s.familyId === params[0] && String(s.userId) === String(params[1]) && s.revokedAt === null && s.familyExpiresAt > db.now);
            return active && user(params[1]) ? [{ ok: 1 }] : [];
        }
        // user 20 = a seller with store 30 and site 40; user 21 = the store user of store 30; order 501 was placed there
        const scopes = [
            ['SELECT 1 AS ok FROM sale_order AS so INNER JOIN sale AS s ON s.id = so.sale_id LEFT JOIN store', { 501: [7, 20, 21], 502: [8, 90, 91] }],
            ['SELECT 1 AS ok FROM store WHERE id = ?', { 30: [20, 21], 31: [90, 91] }],
            ['SELECT 1 AS ok FROM store WHERE seller_id = ?', { 20: [20, 21], 90: [90, 91] }],
            ['SELECT 1 AS ok FROM site AS si', { 40: [20, 21], 41: [90, 91] }],
            ['SELECT 1 AS ok FROM delivery_boy', { 80: [22], 81: [92] }]
        ];
        for (const [start, owners] of scopes) {
            if (sql.startsWith(start)) return (owners[params[0]] || []).map(String).includes(String(params[1])) ? [{ ok: 1 }] : [];
        }
        for (const [table, type] of [['FROM sale_order AS so', 'order'], ['FROM buyer_delivery_address', 'address'], ['FROM rt_user_wish_list', 'wishlist']]) {
            if (sql.startsWith('SELECT 1 AS ok ' + table)) return String(db.owners[type][params[0]]) === String(params[1]) ? [{ ok: 1 }] : [];
        }
        if (sql.startsWith('SELECT 1 AS ok FROM sec_user')) {
            const u = user(params[0]);
            return u && u.roles.includes(params[1]) ? [{ ok: 1 }] : [];
        }
        if (sql.startsWith('SELECT email_id AS emailId, mobile_number')) {
            const u = user(params[0]);
            return u ? [{ emailId: u.email, mobileNumber: u.mobile }] : [];
        }
        if (sql.startsWith('INSERT INTO auth_login_code')) {
            const [hash, userId, role, roleVerified, siteId, clientType, ttl] = params;
            db.codes.push({ hash, userId, role, roleVerified, siteId, clientType, expiresAt: db.now + ttl, usedAt: null });
            return { affectedRows: 1 };
        }
        if (sql.startsWith('UPDATE auth_login_code SET used_at = UTC_TIMESTAMP() WHERE code_hash')) {
            const c = db.codes.find((x) => x.hash === params[0] && x.usedAt === null && x.expiresAt > db.now);
            if (c) c.usedAt = db.now;
            return { affectedRows: c ? 1 : 0 };
        }
        if (sql.startsWith('UPDATE auth_login_code SET used_at = UTC_TIMESTAMP() WHERE user_id')) {
            db.codes.filter((x) => String(x.userId) === String(params[0]) && x.usedAt === null).forEach((x) => { x.usedAt = db.now; });
            return { affectedRows: 1 };
        }
        if (sql.startsWith('SELECT user_id AS userId, role')) return db.codes.filter((x) => x.hash === params[0]);
        if (sql.startsWith('INSERT INTO auth_refresh_session') && sql.includes('VALUES')) {
            const [hash, familyId, userId, role, roleVerified, siteId, clientType, ttl, familyTtl] = params;
            const row = { id: db.nextId++, hash, familyId, userId, role, roleVerified, siteId, clientType, expiresAt: db.now + ttl, familyExpiresAt: db.now + familyTtl, rotatedAt: null, replacedById: null, revokedAt: null, reason: null };
            db.sessions.push(row);
            return { insertId: row.id, affectedRows: 1 };
        }
        if (sql.startsWith('INSERT INTO auth_refresh_session') && sql.includes('SELECT ?')) {
            const [hash, ttl, previousId] = params;
            const prev = db.sessions.find((s) => s.id === previousId);
            const row = Object.assign({}, prev, { id: db.nextId++, hash, expiresAt: Math.min(db.now + ttl, prev.familyExpiresAt), rotatedAt: null, replacedById: null, revokedAt: null, reason: null });
            db.sessions.push(row);
            return { insertId: row.id, affectedRows: 1 };
        }
        if (sql.startsWith('SELECT id, family_id AS familyId')) return db.sessions.filter((s) => s.hash === params[0]).map(sessionView);
        if (sql.startsWith('SELECT id, (rotated_at IS NULL')) {
            return db.sessions.filter((s) => s.id === params[0]).map((s) => ({ id: s.id, isUnused: s.rotatedAt === null && s.revokedAt === null ? 1 : 0 }));
        }
        if (sql.startsWith('SELECT family_id AS familyId, client_type')) return db.sessions.filter((s) => s.hash === params[0]).map(sessionView);
        if ((m = /^UPDATE auth_refresh_session SET revoked_at = UTC_TIMESTAMP\(\), revoke_reason = \? WHERE (family_id|user_id|id) = \?/.exec(sql))) {
            const field = { family_id: 'familyId', user_id: 'userId', id: 'id' }[m[1]];
            const hit = db.sessions.filter((s) => String(s[field]) === String(params[1]) && (s.revokedAt === null || m[1] === 'id'));
            hit.forEach((s) => { s.revokedAt = db.now; s.reason = params[0]; });
            return { affectedRows: hit.length };
        }
        if (sql.startsWith('UPDATE auth_refresh_session SET rotated_at')) {
            const s = db.sessions.find((x) => x.id === params[1]);
            if (s.rotatedAt === null) s.rotatedAt = db.now;
            s.replacedById = params[0];
            return { affectedRows: 1 };
        }
        if (sql.startsWith('INSERT INTO auth_otp_guard')) {
            if (!db.otp[params[0]]) db.otp[params[0]] = { hash: '', expiresAt: db.now, attempts: 0, usedAt: null, sends: 0, windowAt: db.now };
            return { affectedRows: 1 };
        }
        if (sql.startsWith('SELECT send_count AS sendCount')) {
            const r = db.otp[params[1]];
            return [{ sendCount: r.sends, windowOver: r.windowAt <= db.now - params[0] ? 1 : 0 }];
        }
        if (sql.startsWith('UPDATE auth_otp_guard SET otp_hash')) {
            const [hash, ttl, sends, reset, mobile] = params;
            Object.assign(db.otp[mobile], { hash, expiresAt: db.now + ttl, attempts: 0, usedAt: null, sends }, reset ? { windowAt: db.now } : {});
            return { affectedRows: 1 };
        }
        if (sql.startsWith('UPDATE auth_otp_guard SET attempts')) {
            const r = db.otp[params[0]];
            const ok = r && r.usedAt === null && r.expiresAt > db.now && r.attempts < params[1];
            if (ok) r.attempts++;
            return { affectedRows: ok ? 1 : 0 };
        }
        if (sql.startsWith('UPDATE auth_otp_guard SET used_at')) {
            const r = db.otp[params[0]];
            const ok = r && r.hash === params[1] && r.usedAt === null;
            if (ok) r.usedAt = db.now;
            return { affectedRows: ok ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO auth_one_time')) {
            db.oneTime.push({ hash: params[0], kind: params[1], subject: params[2], expiresAt: db.now + params[3], usedAt: null });
            return { affectedRows: 1 };
        }
        if (sql.startsWith('UPDATE auth_one_time SET used_at')) {
            const bySubject = sql.includes('subject = ?');
            const r = db.oneTime.find((x) => x.hash === params[0] && x.kind === params[1] && (!bySubject || x.subject === params[2]) && x.usedAt === null && x.expiresAt > db.now);
            if (r) r.usedAt = db.now;
            return { affectedRows: r ? 1 : 0 };
        }
        if (sql.startsWith('SELECT subject FROM auth_one_time')) return db.oneTime.filter((x) => x.hash === params[0]);
        if (sql.startsWith('INSERT INTO auth_attempt')) {
            const r = db.attempts[params[0]];
            if (!r || r.windowAt <= db.now - params[1]) db.attempts[params[0]] = { count: 1, windowAt: db.now };
            else r.count++;
            return { affectedRows: 1 };
        }
        if (sql.startsWith('SELECT attempts FROM auth_attempt')) return db.attempts[params[0]] ? [{ attempts: db.attempts[params[0]].count }] : [];
        if (sql.startsWith('DELETE FROM auth_attempt')) { delete db.attempts[params[0]]; return { affectedRows: 1 }; }
        throw new Error('fake database: unexpected SQL: ' + sql.slice(0, 80));
    };

    // Looks like a mysql2 promise pool. Transactions are serialised, like rows locked FOR UPDATE.
    let queue = Promise.resolve();
    db.pool = {
        query: async (sql, params) => [db.run(sql, params)],
        getConnection: async () => {
            let unlock;
            const previous = queue;
            queue = new Promise((resolve) => { unlock = resolve; });
            await previous;
            return {
                beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {},
                query: async (sql, params) => [db.run(sql, params)],
                release: () => unlock()
            };
        }
    };
    return db;
}

module.exports = { createFakeDb };
