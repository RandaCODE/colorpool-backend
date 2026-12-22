// "Today" for the admin figures means today in Nigeria. The server runs on UTC
// (Render), where midnight is 1am in Lagos, so a day counted from the server's
// own midnight started an hour late and left 00:00-01:00 in the day before.
//
// Nigeria keeps West Africa Time (UTC+1) all year with no daylight saving, so a
// fixed offset is exact.
const LAGOS_TZ = 'Africa/Lagos';
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

// Midnight in Lagos at the start of the day that `at` falls in.
function startOfLagosDay(at = new Date()) {
    const shifted = new Date(at.getTime() + LAGOS_OFFSET_MS);
    shifted.setUTCHours(0, 0, 0, 0);
    return new Date(shifted.getTime() - LAGOS_OFFSET_MS);
}

module.exports = { LAGOS_TZ, startOfLagosDay };
