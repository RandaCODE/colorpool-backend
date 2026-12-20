/**
 * The referral free bet a player can actually stake right now.
 *
 * Returns the free-bet balance in kobo if it has not expired, otherwise 0. One
 * rule, used everywhere the app is told about the free bet - the game state,
 * the bet response, the referral dashboard - so the app is never offered a
 * free bet the server would then refuse. Decided on the server's clock, since
 * the phone's can be set to anything.
 *
 * POST /bet does not call this to decide whether a stake is allowed. It applies
 * the same rule inside its update filter instead, which is the only place the
 * check cannot race with the expiry.
 */
function liveFreeBetKobo(user, nowMs = Date.now()) {
    if (!user || !(user.freeBetBalance > 0) || !user.freeBetExpiresAt) return 0;
    const expiresMs = new Date(user.freeBetExpiresAt).getTime();
    return Number.isFinite(expiresMs) && expiresMs > nowMs ? user.freeBetBalance : 0;
}

module.exports = { liveFreeBetKobo };
