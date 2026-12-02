'use strict';
// Adapters for API Gateway PROXY integration (REST v1 and HTTP API v2 event formats).
// They are needed because only proxy integration gives the code the real request headers and lets it set
// the HTTP status and cookies. The existing "handler" export is unchanged.
const config = require('./config');
const authRoutes = require('./httpRoutes');

function normalise(input) {
    const v2 = input.version === '2.0';
    const headers = {};
    Object.keys(input.headers || {}).forEach((name) => { headers[name.toLowerCase()] = input.headers[name]; });
    if (v2 && Array.isArray(input.cookies)) headers.cookie = input.cookies.join('; ');
    const http = (input.requestContext && input.requestContext.http) || {};
    const body = input.body && input.isBase64Encoded ? Buffer.from(input.body, 'base64').toString('utf8') : input.body || '';
    // REST API: requestContext.path includes the stage. HTTP API: rawPath does.
    const publicPath = (v2 ? input.rawPath : input.requestContext && input.requestContext.path) || input.path || input.rawPath || '';
    return { v2: v2, method: input.httpMethod || http.method || 'POST', path: input.path || input.rawPath || '', publicPath: publicPath, headers: headers, body: body };
}

function reply(v2, status, headers, body, cookie) {
    const response = { statusCode: status, headers: Object.assign({}, headers), body: body === null ? '' : JSON.stringify(body) };
    if (cookie) {
        if (v2) response.cookies = [cookie];
        else response.headers['Set-Cookie'] = cookie;
    }
    return response;
}

// The main API does not use cookies, so it never needs Access-Control-Allow-Credentials.
function apiCorsHeaders() {
    return {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Strict-Transport-Security': 'max-age=31536000',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS'
    };
}

// run(event, context, requestInfo) resolves the same object the non-proxy "handler" resolves.
function createProxyHandler(run) {
    return async function (input, context) {
        const request = normalise(input);
        if (request.method === 'OPTIONS') return reply(request.v2, 204, apiCorsHeaders(), null);
        let event;
        try { event = request.body ? JSON.parse(request.body) : {}; } catch (e) { event = null; }
        if (!event || typeof event !== 'object') return reply(request.v2, 400, apiCorsHeaders(), { message: 'Request body is not valid JSON' });
        // Headers travel separately; they are never merged into the event.
        const requestInfo = { headers: request.headers, rejection: null };
        const result = await run(event, context, requestInfo);
        const rejection = requestInfo.rejection;
        const body = rejection ? Object.assign({ errorCode: rejection.code }, result) : result;
        return reply(request.v2, rejection ? rejection.status : 200, apiCorsHeaders(), body === undefined ? null : body);
    };
}

function createAuthHandler(getPool) {
    return async function (input, context) {
        if (context) context.callbackWaitsForEmptyEventLoop = false;
        const request = normalise(input);
        const result = await authRoutes.handle(request, getPool);
        return reply(request.v2, result.statusCode, result.headers, result.body, result.cookie);
    };
}

const AUTH_PATH = /\/auth\/(session|refresh|logout)\/?$/;

// A deployment setting, never guessed from the request: without proxy integration the whole event is the
// client's body, which could otherwise pretend to carry real headers.
const isProxyIntegration = () => String(process.env.AUTH_INTEGRATION || '').trim().toLowerCase() === 'proxy';

// With proxy integration API Gateway always wraps the request like this; the client controls only headers and body.
// Direct Lambda invocations (warm-up, Lambda-to-Lambda) do not have this shape.
const isGatewayRequest = (event) => !!(event && event.requestContext && (event.httpMethod || event.requestContext.http));

// The ONE Lambda handler.
//   AUTH_INTEGRATION unset  : exactly the original behaviour (the event is the request body).
//   AUTH_INTEGRATION=proxy  : API Gateway proxy requests; also serves /auth/* when getPool is given.
function createHandler(run, getPool) {
    const api = createProxyHandler(run);
    const auth = getPool ? createAuthHandler(getPool) : null;
    return function (event, context) {
        if (!isProxyIntegration() || !isGatewayRequest(event)) return run(event, context, null);
        if (auth && AUTH_PATH.test(normalise(event).path)) return auth(event, context);
        return api(event, context);
    };
}

module.exports = { normalise, createHandler };
