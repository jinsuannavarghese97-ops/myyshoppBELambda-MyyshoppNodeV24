'use strict';
// For existing code that builds SQL as text. New code must use "?" parameters instead.
const { escape } = require('mysql2');
const redact = require('./redact');

// A complete, quoted and escaped SQL string literal. Do not add quotes around the result.
const literal = (value) => escape(value === null || value === undefined ? '' : String(value));

// The request as stored in error_log.api_params: secrets masked, then escaped.
function eventLiteral(event) {
    let text = '';
    try { text = JSON.stringify(redact(event)) || ''; } catch (e) { text = '[unserializable]'; }
    return literal(text);
}

module.exports = { literal, eventLiteral };
