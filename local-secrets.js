'use strict';
// LOCAL DEVELOPMENT ONLY. Loads the dev settings from AWS Secrets Manager (secret "myyShopp/dev") into process.env,
// instead of keeping the values in .env. Used by the local-server.js files only; the Lambdas never require this file.
//
// - Needs AWS credentials on this machine (AWS_PROFILE / ~/.aws/credentials / env vars) with secretsmanager:GetSecretValue.
// - Values from the secret win over .env. .env is still read for local-only settings (LOCAL_PORT, AUTH_COOKIE_PATH ...).
// - If the secret cannot be read, it falls back to .env and says so. Force .env only with LOCAL_ENV_SOURCE=file.
// - Stage: LOCAL_STAGE=dev (default) reads secret "myyShopp/dev" and DB_NAME from devdbdatabase;
//   LOCAL_STAGE=test reads "myyShopp/test" and DB_NAME from testdbdatabase;
//   LOCAL_STAGE=prod reads "myyShopp/prod" (DB_USER from dbusername, DB_NAME from dbname) - this is the PRODUCTION database.
// - Override the secret or region with LOCAL_SECRET_ID / LOCAL_SECRET_REGION.
const { spawnSync } = require('child_process');

const STAGE = String(process.env.LOCAL_STAGE || 'dev').trim().toLowerCase();
if (['dev', 'test', 'prod'].indexOf(STAGE) < 0) { console.error('[local] LOCAL_STAGE must be dev, test or prod, got: ' + STAGE); process.exit(1); }
const SECRET_ID = process.env.LOCAL_SECRET_ID || ('myyShopp/' + STAGE);
const REGION = process.env.LOCAL_SECRET_REGION || 'ap-south-1';

// Secret key -> the name the local servers expect. Every other key is copied as it is (AUTH_*, ES_*, secretKey ...).
const ALIASES = {
    DB_HOST: 'dbhost',
    DB_PORT: 'dbport',
    DB_USER: 'dbuser',
    DB_PASSWORD: 'dbpassword',
    DB_NAME: STAGE + 'dbdatabase',
    accessKey: 'ES_ACCESS_KEY_ID' // accessKey and ES_ACCESS_KEY_ID are the same key; secretKey is separate
};

// The Secrets Manager call is async but the local servers start synchronously, so it runs in a child process.
const FETCH = [
    "const sdk = require('@aws-sdk/client-secrets-manager');",
    "const c = new sdk.SecretsManagerClient({ region: process.env.S_REGION });",
    "c.send(new sdk.GetSecretValueCommand({ SecretId: process.env.S_ID }))",
    "  .then(d => process.stdout.write(d.SecretString))",
    "  .catch(e => { process.stderr.write(String(e && e.message || e)); process.exit(1); });"
].join('\n');

function load(envFile) {
    if (envFile) { try { process.loadEnvFile(envFile); } catch (e) { console.warn('[local] .env not loaded: ' + e.message); } }
    if (String(process.env.LOCAL_ENV_SOURCE || '').toLowerCase() === 'file') {
        console.log('[local] Using .env only (LOCAL_ENV_SOURCE=file)');
        return false;
    }
    const r = spawnSync(process.execPath, ['-e', FETCH], {
        cwd: __dirname, // resolves @aws-sdk/client-secrets-manager from this project's node_modules
        env: Object.assign({}, process.env, { S_ID: SECRET_ID, S_REGION: REGION }),
        encoding: 'utf8',
        timeout: 20000
    });
    if (r.status !== 0) {
        console.warn('[local] Could not read secret "' + SECRET_ID + '" (' + (r.stderr || r.error || 'unknown error').toString().trim().slice(0, 200) + '). Falling back to .env');
        return false;
    }
    const values = JSON.parse(r.stdout);
    Object.keys(values).forEach(function (k) { process.env[k] = String(values[k]); });
    // The prod secret names these dbusername and dbname (the RDS secret layout).
    if (values.dbuser === undefined && values.dbusername !== undefined) values.dbuser = values.dbusername;
    if (STAGE === 'prod' && values.proddbdatabase === undefined && values.dbname !== undefined) values.proddbdatabase = values.dbname;
    // The test secret is currently a copy of dev: without testdbdatabase, use devdbdatabase.
    if (STAGE === 'test' && values[STAGE + 'dbdatabase'] === undefined && values.devdbdatabase !== undefined) {
        console.warn('[local] ' + STAGE + 'dbdatabase is not in "' + SECRET_ID + '"; using devdbdatabase');
        values[STAGE + 'dbdatabase'] = values.devdbdatabase;
    }
    Object.keys(ALIASES).forEach(function (target) {
        if (values[ALIASES[target]] !== undefined) process.env[target] = String(values[ALIASES[target]]);
    });
    console.log('[local] Loaded ' + Object.keys(values).length + ' settings from Secrets Manager secret "' + SECRET_ID + '" (stage: ' + STAGE + ', database: ' + (process.env.DB_NAME || 'MISSING ' + STAGE + 'dbdatabase') + ')');
    if (STAGE === 'prod') console.warn('[local] WARNING: connected to the PRODUCTION database (' + process.env.DB_HOST + '). Changes made here are real.');
    return true;
}

module.exports = { load };
