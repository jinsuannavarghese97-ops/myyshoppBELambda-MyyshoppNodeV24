'use strict';
// MY uses a mysql2 callback pool, CART uses a mysql2/promise pool. This gives both the same small interface.
// A transaction always runs on ONE connection taken from the pool.

function wrap(pool) {
    const promisePool = typeof pool.promise === 'function' ? pool.promise() : pool;
    return {
        query: async function (sql, params) {
            const result = await promisePool.query(sql, params || []);
            return result[0];
        },
        transaction: async function (work) {
            const connection = await promisePool.getConnection();
            try {
                await connection.beginTransaction();
                const value = await work(async function (sql, params) {
                    const result = await connection.query(sql, params || []);
                    return result[0];
                });
                await connection.commit();
                return value;
            } catch (error) {
                try { await connection.rollback(); } catch (e) { /* keep the original error */ }
                throw error;
            } finally {
                connection.release();
            }
        }
    };
}

module.exports = { wrap };
