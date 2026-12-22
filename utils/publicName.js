/**
 * The name other players see (Live Bets, Top Wins, the referral code check).
 * A name the player chose at sign-up is shown as it is. Accounts made before
 * sign-up asked for one carry the start of their email address instead: that is
 * cut to its first two letters ("tu***"), so no part of an address is published.
 * No name at all reads "Player".
 *
 * @param {string} name - the name on record: a display name, or an email prefix
 * @param {string} [email] - the player's email, only to recognise a name taken from it
 * @returns {string}
 */
const publicName = (name, email) => {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!n || n === 'User' || n === 'Player') return 'Player';
    const local = typeof email === 'string' ? email.split('@')[0].trim().toLowerCase() : '';
    if (!n.includes('@') && n.toLowerCase() !== local) return n;
    const bare = n.split('@')[0].trim();
    return bare ? bare.slice(0, bare.length > 2 ? 2 : 1) + '***' : 'Player';
};

module.exports = { publicName };
