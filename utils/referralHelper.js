const { User } = require('../models');

/**
 * Generates a unique referral code.
 * Format: CP + 5 random alphanumeric characters (e.g., CP83FJ2)
 */
const generateReferralCode = async () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let isUnique = false;
    let code = '';

    while (!isUnique) {
        code = 'CP';
        for (let i = 0; i < 5; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }

        // Check if code exists. read('primary'): a secondary that has not caught
        // up could miss a code minted moments ago and hand out a duplicate, which
        // the unique index then rejects on write.
        const existingUser = await User.findOne({ referralCode: code }).read('primary');
        if (!existingUser) {
            isUnique = true;
        }
    }

    return code;
};

module.exports = { generateReferralCode };
