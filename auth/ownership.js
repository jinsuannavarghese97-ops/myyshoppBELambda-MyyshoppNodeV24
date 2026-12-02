'use strict';
// Database checks behind a valid access token.
const { toId } = require('./sessions');

// Records that requests identify only by their own id. buyer.id is the same as sec_user.id.
const RESOURCES = Object.freeze({
    order: 'SELECT 1 AS ok FROM sale_order AS so INNER JOIN sale AS s ON s.id = so.sale_id WHERE so.id = ? AND s.buyer_id = ?',
    address: 'SELECT 1 AS ok FROM buyer_delivery_address WHERE id = ? AND buyer_id = ?',
    wishlist: 'SELECT 1 AS ok FROM rt_user_wish_list WHERE id = ? AND sec_user_id = ?',
    // the buyer of the order, or the seller / store it was placed with
    orderRead: 'SELECT 1 AS ok FROM sale_order AS so INNER JOIN sale AS s ON s.id = so.sale_id LEFT JOIN store AS st ON st.id = so.store_id ' +
        'WHERE so.id = ? AND (s.buyer_id = ? OR st.seller_id = ? OR st.sec_user_id = ?) LIMIT 1',
    // seller.id is the seller's sec_user.id; a store user is store.sec_user_id
    storeScope: 'SELECT 1 AS ok FROM store WHERE id = ? AND (seller_id = ? OR sec_user_id = ?) LIMIT 1',
    sellerScope: 'SELECT 1 AS ok FROM store WHERE seller_id = ? AND (seller_id = ? OR sec_user_id = ?) LIMIT 1',
    siteScope: 'SELECT 1 AS ok FROM site AS si LEFT JOIN store AS st ON st.seller_id = si.seller_id ' +
        'WHERE si.id = ? AND (si.seller_id = ? OR st.sec_user_id = ?) LIMIT 1',
    deliveryBoy: 'SELECT 1 AS ok FROM delivery_boy WHERE id = ? AND sec_user_id = ?'
});

// Logout, password change, refresh-token reuse or disabling the user take effect immediately on protected
// routes, instead of only when the 15-minute access token expires.
async function isSessionActive(db, identity) {
    const rows = await db.query(
        'SELECT 1 AS ok FROM auth_refresh_session AS a INNER JOIN sec_user AS u ON u.id = a.user_id ' +
        'WHERE a.family_id = ? AND a.user_id = ? AND a.revoked_at IS NULL AND a.family_expires_at > UTC_TIMESTAMP() AND u.enabled IS TRUE LIMIT 1',
        [identity.sessionId, identity.userId]);
    return rows.length > 0;
}

// resources: [{ type, id }]. true only if EVERY record belongs to the user.
async function ownsAll(db, resources, userId) {
    for (const resource of resources) {
        const id = toId(resource.id);
        if (!id || !Object.prototype.hasOwnProperty.call(RESOURCES, resource.type)) return false;
        // a seller naming their own seller id needs no lookup (they may not have a store yet)
        if (resource.type === 'sellerScope' && id === String(userId)) continue;
        const sql = RESOURCES[resource.type];
        // first "?" is the record id, every other one is the user id
        const params = [id].concat(new Array(sql.split('?').length - 2).fill(userId));
        const rows = await db.query(sql, params);
        if (!rows.length) return false;
    }
    return true;
}

module.exports = { RESOURCES, isSessionActive, ownsAll };
