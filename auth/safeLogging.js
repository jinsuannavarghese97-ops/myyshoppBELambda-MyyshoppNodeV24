'use strict';
// Many handlers log whole objects. This masks secret-named fields in every object passed to console.*.
// It cannot mask a secret that is already part of a plain string.
//   LOG_REDACTION = off  disables it.
const redact = require('./redact');

const isPlain = (value) => Array.isArray(value) ||
    (value !== null && typeof value === 'object' && [Object.prototype, null].indexOf(Object.getPrototypeOf(value)) !== -1);

function clean(value) {
    if (!isPlain(value)) return value; // strings, numbers, Errors, class instances
    try { return redact(value); } catch (e) { return '[unloggable]'; }
}

let installed = false;
function install(target) {
    const sink = target || console;
    if (installed && !target) return;
    if (String(process.env.LOG_REDACTION || '').trim().toLowerCase() === 'off') return;
    if (!target) installed = true;
    ['log', 'info', 'warn', 'error', 'debug'].forEach(function (name) {
        const original = sink[name];
        if (typeof original !== 'function') return;
        sink[name] = function () { return original.apply(sink, Array.prototype.map.call(arguments, clean)); };
    });
}

module.exports = { install };
