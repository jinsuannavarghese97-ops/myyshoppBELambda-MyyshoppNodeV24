'use strict';
// JSON.stringify replacer: database errors and stack traces must not reach the browser.
const ALWAYS = new Set(['sqlMessage', 'sqlState', 'sql', 'stack']);
const ERROR_NAMES = new Set(['e', 'err', 'error']);

module.exports = function responseSafe(key, value) {
    if (ALWAYS.has(key)) return undefined;
    if (ERROR_NAMES.has(key) && value !== null && typeof value === 'object') return undefined;
    return value;
};
