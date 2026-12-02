let jwt = require('jsonwebtoken');
let crypto = require('crypto')
const EVP_BytesToKey = require('evp_bytestokey')
let methods = {};
let queryExecution = require('../queryExecution');
const security = require('../auth/security');

methods.changePassword = function (client,jsonObj , event, callback) {
    const decoded = event.token ? (jwt.decode(event.token) || {}) : null
    const oldPasswordText = event.token ? decoded.oldPasswordInChangePwrd : jsonObj.oldPassword
    const newPasswordText = event.token ? decoded.newPasswordInChangePwrd : jsonObj.newPassword
    const userId = security.safeInt(event.token ? decoded.userIdInChangePwrd : jsonObj.userId)
    const mismatch = {
        "success": "0",
        "errorMessage": "Current password does not match",
        "successMessage": ""
    }
    if (userId === '0' || typeof oldPasswordText !== 'string' || typeof newPasswordText !== 'string' || !newPasswordText) {
        return callback(mismatch);
    }

    let queryConfigKey = "SELECT config_value FROM configuration WHERE config_key = 'loginKey'"
    queryExecution.queryExecution(client,jsonObj ,event, queryConfigKey,[], function (response) {
        if (response.success == '0') {
            return callback(response);
        }
        let algorithm = 'aes256'; // or any other algorithm supported by OpenSSL
        let key = response.result[0].config_value;
        const KEY_SIZE = 32;
        const result = EVP_BytesToKey(key, null, KEY_SIZE * 8, 16)
        const encrypt = (text) => {
            const cipher = crypto.createCipheriv(algorithm, result.key, result.iv);
            return cipher.update(text, 'utf8', 'hex') + cipher.final('hex');
        }
        const encryptedOldPassword = encrypt(oldPasswordText)
        const encryptedNewPassword = encrypt(newPasswordText)

        // F7: limit guesses of the current password. The role sent by the client is no longer used.
        security.allowAttempt(client, 'pwd:' + userId).then(function (allowed) {
            if (!allowed) {
                return callback({
                    "success": "0",
                    "errorMessage": "Too many attempts. Please try again after some time.",
                    "successMessage": ""
                });
            }
            let queryString = "select password from sec_user where id =? and react_password =? and enabled is true "
            queryExecution.queryExecution(client,jsonObj ,event, queryString,[userId,encryptedOldPassword], function (response) {
                if (response.success == '0') {
                    return callback(response);
                }
                if (response.result.length === 0) {
                    return callback(mismatch);
                }
                // data_clone used to hold a readable copy of the password; it is now cleared.
                let updateQry = "UPDATE sec_user SET react_password=?,data_clone=? where id =?;"
                queryExecution.queryExecution(client, jsonObj, event, updateQry,[encryptedNewPassword,'',userId], function (response) {
                    if (response.success == '0') {
                        return callback(response);
                    }
                    security.clearAttempts(client, 'pwd:' + userId).then(function () {
                        callback({
                            success: "1",
                            result: {
                                userData: []
                            },
                            errorMessage: "",
                            successMessage: "Sucess"
                        })
                    });
                });
            });
        });
    });
}
module.exports = methods;
