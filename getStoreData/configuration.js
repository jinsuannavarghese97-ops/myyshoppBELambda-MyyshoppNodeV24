let methods = {};
let queryExecution = require('../queryExecution');
// This route needs no login, and the same table holds credentials. Only listed settings are returned.
// PUBLIC_CONFIG_KEYS (comma separated) adds keys; names that look like credentials are refused even then.
const CREDENTIAL = /secret|password|passwd|pwd|salt|token|loginkey|accesskey|apikey|private/i;
const isPublicKey = (key) => typeof key === 'string' && !CREDENTIAL.test(key) &&
    ['WorldlineUrl'].concat(String(process.env.PUBLIC_CONFIG_KEYS || '').split(',').map((k) => k.trim()).filter(Boolean)).indexOf(key) !== -1;

methods.configuration = function (client, jsonObj, event, callback) {
    if (!isPublicKey(event.configKey)) {
        console.warn('config_key_refused', String(event.configKey).slice(0, 60));
        return callback({ success: '0', errorMessage: 'Not available', successMessage: '' });
    }
    let configurationQuery = " select config_value from configuration where config_key = ?; "
    queryExecution.queryExecution(client, jsonObj, event, configurationQuery, [event.configKey], function (response) {
        callback(response);
    });
}

methods.s3configuration = function (client, jsonObj, event, callback) {
    // let configurationQuery = "select (select config_value from configuration where config_key = 's3bucketAccessKey') as accessKey, (select config_value from configuration where config_key = 's3bucketSecretKey') as secretKey, (select config_value from configuration where config_key = 'storeDigS3BucketName') as bucketName ; "
    let configurationQuery = "select (select config_value from configuration where config_key = 'storeDigS3BucketName') as bucketName ; "

    queryExecution.queryExecution(client, jsonObj, event, configurationQuery, [], function (response) {
        callback(response);
    });
}

module.exports = methods;