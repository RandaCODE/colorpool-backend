/**
 * Test-only sign-in for the routers that check their own tokens (referrals,
 * bonuses), so tests can reach them the way they reach index.js. It mirrors the
 * SYNTH_TOKEN_ bypass in index.js's verifyToken and is live under the same two
 * conditions only: NODE_ENV=test and ALLOW_TEST_HOOKS=true. index.js refuses to
 * start in production with ALLOW_TEST_HOOKS set.
 *
 * @param {string} token - the bearer token from the request
 * @returns {{uid: string, email: string} | null} the test user, or null for a real token
 */
function testUserFor(token) {
    if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_TEST_HOOKS !== 'true') return null;
    if (typeof token !== 'string' || !token.startsWith('SYNTH_TOKEN_')) return null;
    const uid = token.slice('SYNTH_TOKEN_'.length);
    return uid ? { uid, email: `${uid.toLowerCase()}@colorpool.com` } : null;
}

module.exports = { testUserFor };
