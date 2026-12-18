'use strict';
// Loads the settings for this Lambda's stage from AWS Secrets Manager into process.env, once per cold start.
// Replaces keeping DB / auth / OpenSearch values in Lambda environment variables.
//
// - The stage is the "alias" environment variable (dev, test, testProd, aurora_test, Axis_Test, PROD, PROD_TOKEN).
//   Keep "alias" itself as an environment variable.
// - Environment variables that are already set win over the secret, so values can still be overridden (or rolled back)
//   from the Lambda console. Delete an environment variable and the secret value is used.
// - SECRET_ID (environment variable) overrides the secret chosen for the alias. SECRETS_LOADER=off turns this file off.
// - The Lambda role needs secretsmanager:GetSecretValue on the secret.
const SECRET_BY_ALIAS = {
    dev: 'myyShopp/dev',
    aurora_test: 'myyShopp/dev',
    Axis_Test: 'myyShopp/dev',
    test: 'myyShopp/test',
    testProd: 'myyShopp/test',
    PROD: 'myyShopp/prod',
    PROD_TOKEN: 'myyShopp/prod'
};
const PROD_ALIASES = ['PROD', 'PROD_TOKEN'];
// These aliases use their own database, so they must never fall back to the shared dbhost / dbuser / dbpassword.
const OWN_DB_ALIASES = ['PROD_TOKEN'];

async function fetchSecretString(secretId) {
    const region = process.env.AWS_REGION || 'ap-south-1';
    let v3;
    try { v3 = require('@aws-sdk/client-secrets-manager'); } catch (e) { v3 = null; }
    if (v3) {
        const sm = new v3.SecretsManagerClient({ region: region });
        return (await sm.send(new v3.GetSecretValueCommand({ SecretId: secretId }))).SecretString;
    }
    const AWS = require('aws-sdk');
    return (await new AWS.SecretsManager({ region: region }).getSecretValue({ SecretId: secretId }).promise()).SecretString;
}

function normalise(values, alias) {
    // The prod secret uses the RDS layout (dbusername, dbname); the code reads dbuser and <alias>dbdatabase.
    if (values.dbuser === undefined && values.dbusername !== undefined) values.dbuser = values.dbusername;
    const dbKey = alias + 'dbdatabase';
    if (values[dbKey] === undefined && process.env[dbKey] === undefined) {
        if (values.dbname !== undefined) values[dbKey] = values.dbname;
        else if (PROD_ALIASES.indexOf(alias) < 0 && values.devdbdatabase !== undefined) values[dbKey] = values.devdbdatabase; // test secret is a copy of dev
    }
    if (values.accessKey === undefined && values.ES_ACCESS_KEY_ID !== undefined) values.accessKey = values.ES_ACCESS_KEY_ID; // same key, two names
    return values;
}

function applyToEnv(values) {
    let added = 0;
    Object.keys(values).forEach(function (k) {
        if (process.env[k] === undefined || process.env[k] === '') { process.env[k] = String(values[k]); added++; }
    });
    return added;
}

async function load(alias) {
    if (String(process.env.SECRETS_LOADER || '').toLowerCase() === 'off') return;
    const secretId = process.env.SECRET_ID || SECRET_BY_ALIAS[alias];
    if (!secretId) throw new Error('secretsLoader: no secret is mapped to alias "' + alias + '". Add it to SECRET_BY_ALIAS or set SECRET_ID.');
    let values;
    try {
        values = normalise(JSON.parse(await fetchSecretString(secretId)), alias);
    } catch (err) {
        // Environment variables still hold the settings (not removed yet): keep running and say so.
        const haveEnv = (process.env[alias + 'dbhost'] || process.env.dbhost) && process.env.AUTH_JWT_SECRET;
        if (haveEnv) { console.warn('secretsLoader: could not read "' + secretId + '" (' + (err && err.message) + '); using environment variables'); return; }
        throw new Error('secretsLoader: cannot read secret "' + secretId + '": ' + (err && err.message));
    }
    const added = applyToEnv(values);
    if (OWN_DB_ALIASES.indexOf(alias) >= 0 && !process.env[alias + 'dbhost']) {
        throw new Error('secretsLoader: "' + secretId + '" has no ' + alias + 'dbhost / ' + alias + 'dbuser / ' + alias + 'dbpassword / ' + alias + 'dbdatabase. Add them (this alias uses its own database).');
    }
    console.log('secretsLoader: loaded ' + added + ' settings from "' + secretId + '" for alias "' + alias + '"');
}

let loading = null;
// Await this at the start of every invocation. It runs once; a failure is retried on the next invocation.
function ensureLoaded(alias) {
    if (!loading) loading = load(alias).catch(function (e) { loading = null; throw e; });
    return loading;
}

module.exports = { ensureLoaded, SECRET_BY_ALIAS };
