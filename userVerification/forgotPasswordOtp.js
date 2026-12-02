let methods = {};
let queryExecution = require('../queryExecution');
const security = require('../auth/security');

methods.forgotPasswordOtp = function (client,jsonObj ,event, callback) {

    let userQuery = "SELECT su.mobile_number as mobile_number,su.id as Id,sr.authority as userRole from sec_user as su " +
        "INNER JOIN sec_user_sec_role as susr on susr.sec_user_id=su.id " +
        "INNER JOIN sec_role as sr on sr.id=susr.sec_role_id where su.id =?;"
    const invalid = {
        success: "0",
        errorMessage: "",
        successMessage: "Invalid"
    };
    const userId = security.safeInt(jsonObj.userId)
    queryExecution.queryExecution(client, jsonObj, event, userQuery,[userId], function (response) {
        if (response.success == '0') {
            return callback(response);
        }
        // One check per request: a user with several roles appears in several rows.
        const user = response.result[0]
        if (!user) {
            return callback(invalid);
        }
        // F5: expiry, attempt limit and single use.
        security.checkOtp(client, user.mobile_number, jsonObj.otp).then(function (valid) {
            if (!valid) {
                return callback(invalid);
            }
            // F6: proof, bound to this account, that resetPassword requires.
            security.issueProof(client, 'pwd_reset', userId, security.LIMITS.resetProofTtlSec).then(function (resetToken) {
                if (!resetToken) {
                    return callback(invalid);
                }
                callback({
                    success: "1",
                    errorMessage: "",
                    userId: user.Id,
                    resetToken: resetToken,
                    successMessage: "Valid"
                });
            });
        });
    })
}
module.exports = methods;
