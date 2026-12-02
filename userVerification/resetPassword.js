let crypto = require('crypto')
let jwt = require('jsonwebtoken');
let methods = {};
let queryExecution = require('../queryExecution');
const security = require('../auth/security');

methods.resetPassword = function (client,jsonObj , event, callback) {

    const decoded = event.token ? jwt.decode(event.token) : null
    const input = event.token ? (decoded || {}) : event
    const userId = security.safeInt(event.token ? input.userIdInResetPwrd : jsonObj.userId)
    const newPasswordText = event.token ? input.newPasswordInResetPwrd : jsonObj.newPassword
    const failed = {
        "success": "0",
        "errorMessage": "Your verification has expired. Please request a new OTP.",
        "successMessage": "Something went wrong."
    }
    if (userId === '0' || typeof newPasswordText !== 'string' || !newPasswordText) {
        return callback(failed);
    }

    let queryConfigKey = "SELECT config_value FROM configuration WHERE config_key = 'loginKey'"
    queryExecution.queryExecution(client, jsonObj, event, queryConfigKey,[], function (response) {
        if (response.success == '0') {
            return callback(response);
        }
        let results = response.result;
        let algorithm = 'aes256'; // or any other algorithm supported by OpenSSL
        let key = results[0].config_value;
        var _evp = require('evp_bytestokey')(Buffer.from(key), null, 256, 16);
        let cipher = crypto.createCipheriv(algorithm, _evp.key, _evp.iv);
        let encryptedNewPassword = cipher.update(newPasswordText, 'utf8', 'hex') + cipher.final('hex');

        // F2/F6: only the holder of the proof issued after THIS account's OTP was verified may reset it.
        security.consumeProof(client, 'pwd_reset', input.resetToken, userId).then(function (proven) {
            if (!proven) {
                return callback(failed);
            }
            let updateQry = "UPDATE sec_user SET react_password=? where id =? "
            queryExecution.queryExecution(client, jsonObj, event, updateQry,[encryptedNewPassword,userId], function (response) {
                if (response.success == '0') {
                    return callback(response);
                }
                security.clearAttempts(client, 'pwd:' + userId).then(function () {
                    callback({
                        "success": "1",
                        "errorMessage": "",
                        "successMessage": "Password updated successfully"
                    });
                });
            });
        });
    });
}

module.exports = methods;
