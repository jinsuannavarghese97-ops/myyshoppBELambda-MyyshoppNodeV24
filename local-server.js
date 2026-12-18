'use strict';
// LOCAL DEVELOPMENT ONLY - not used by the Lambda deployment (index.js never requires this file).
// Stand-in for API Gateway + Lambda: serves HTTP requests on localhost and passes the JSON body to exports.handler
// as the event (the same way the API Gateway integration does). The database connection details come from the
// DB_* values in .env instead of AWS Secrets Manager; index.js itself is not modified.
//
// Run:  npm run start:local        (default: http://localhost:4001/myyshopp)
const http = require('http');
const path = require('path');
const Module = require('module');

require('./local-secrets.js').load(path.join(__dirname, '.env')); // dev settings from Secrets Manager (myyShopp/dev), .env as fallback

const missing = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter(function (k) { return !process.env[k]; });
if (missing.length) { console.error('[local] Missing in secret myyShopp/dev or .env: ' + missing.join(', ')); process.exit(1); }

// index.js reads the DB connection secret through @aws-sdk/client-secrets-manager. Serve it from .env instead.
const secretString = JSON.stringify({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    dbname: process.env.DB_NAME
});
class SecretsManagerClient { send() { return Promise.resolve({ SecretString: secretString }); } }
class GetSecretValueCommand { constructor(input) { this.input = input; } }
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === '@aws-sdk/client-secrets-manager') return { SecretsManagerClient: SecretsManagerClient, GetSecretValueCommand: GetSecretValueCommand };
    return originalLoad.apply(this, arguments);
};

process.env.AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
// Behave like Lambda behind API Gateway proxy integration.
process.env.AUTH_INTEGRATION = 'proxy';
process.env.SECRETS_LOADER = 'off'; // local-secrets.js already loaded the settings; the Lambda-only loader is not needed here
const backend = require('./index.js');

const PORT = Number(process.env.LOCAL_PORT) || 4001;
const BASE_PATH = '/myyshopp';

// Local only: the origin the React dev server runs on.
process.env.AUTH_ALLOWED_ORIGINS = process.env.AUTH_ALLOWED_ORIGINS || 'http://localhost:3000';

function send(res, status, headers, body) {
    res.writeHead(status, headers);
    res.end(body);
}
const JSON_HEADERS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

http.createServer(function (req, res) {
    if (req.method === 'GET') return send(res, 200, JSON_HEADERS, JSON.stringify({ status: 'ok', service: BASE_PATH.slice(1), database: process.env.DB_NAME }));
    let raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        const context = {
            callbackWaitsForEmptyEventLoop: false,
            functionName: 'local' + BASE_PATH.replace('/', '-'),
            awsRequestId: 'local-' + Date.now(),
            getRemainingTimeInMillis: function () { return 30000; }
        };
        // The same event shape API Gateway proxy integration sends to Lambda.
        const input = { httpMethod: req.method, path: req.url.split('?')[0], headers: req.headers, body: raw, requestContext: { requestId: context.awsRequestId } };
        Promise.resolve()
            .then(function () { return backend.handler(input, context); })
            .then(function (result) { send(res, result.statusCode, result.headers, result.body); })
            .catch(function (err) { console.error('[local] handler error:', err && err.message); send(res, 502, JSON_HEADERS, JSON.stringify({ message: String(err && err.message || err) })); });
    });
}).listen(PORT, function () {
    console.log('[local] ' + BASE_PATH + ' listening on http://localhost:' + PORT + BASE_PATH + '  (database: ' + process.env.DB_NAME + ' @ ' + process.env.DB_HOST + ')');
});
