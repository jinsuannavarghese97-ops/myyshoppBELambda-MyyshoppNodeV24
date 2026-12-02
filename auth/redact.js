'use strict';
// For existing log statements and the error_log table: returns a COPY with secrets masked.
// The original object is never modified.
const SENSITIVE = /pass(word|wd)?$|password|pwd|otp|token|secret|authorization|cookie|loginkey|config_?value|credential|encrypted|data_?clone|randomint|cvv|card(number|no)|^auth$|^code$/i;
const MAX_DEPTH = 6;

function redact(value, depth, seen) {
    const level = depth || 0;
    const visited = seen || new WeakSet();
    if (value === null || typeof value !== 'object') return value;
    if (visited.has(value)) return '[Circular]';
    if (level >= MAX_DEPTH) return '[Object]';
    visited.add(value);
    let copy;
    if (Array.isArray(value)) {
        copy = value.map((item) => redact(item, level + 1, visited));
    } else {
        copy = {};
        Object.keys(value).forEach(function (key) {
            copy[key] = SENSITIVE.test(key) ? '[REDACTED]' : redact(value[key], level + 1, visited);
        });
    }
    visited.delete(value);
    return copy;
}

module.exports = (value) => redact(value);
