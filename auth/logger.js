'use strict';
// One JSON line per auth event. Callers pass only ids, roles, operation names and reason codes -
// never tokens, cookies, headers, passwords, OTPs or personal data. The allow-list enforces that.
const ALLOWED = ['operation', 'correlationId', 'outcome', 'reason', 'status', 'code', 'userId', 'role', 'clientType', 'sessionId', 'app', 'mode', 'error'];

function write(level, event, fields) {
    const entry = { timestamp: new Date().toISOString(), level: level, module: 'auth', event: event };
    ALLOWED.forEach(function (name) {
        const value = fields && fields[name];
        if (value === undefined || value === null) return;
        entry[name] = String(value).slice(0, 200);
    });
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    sink(JSON.stringify(entry));
}

module.exports = {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields)
};
