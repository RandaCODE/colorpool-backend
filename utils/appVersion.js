/**
 * The "Update required" policy every app install checks (GET /app-version).
 *
 * min_app_build: the oldest app build number still allowed to play. An install
 * with a lower build number is shown an update screen instead of the game. 0,
 * the default, lets every build in.
 * app_update_url: where that screen's Update button sends the player.
 *
 * Both are typed by hand into the configs collection, so they are read
 * forgivingly: "7" counts as 7, anything unreadable as no minimum, and only an
 * https address is handed to phones to open.
 */
const DEFAULT_APP_UPDATE_URL = 'https://colorpool.com.ng';

/**
 * @param {*} minBuildSetting - the min_app_build value as stored
 * @param {*} updateUrlSetting - the app_update_url value as stored
 * @returns {{minBuild: number, updateUrl: string}}
 */
function appVersionPolicy(minBuildSetting, updateUrlSetting) {
    const minBuild = Math.floor(Number(minBuildSetting));
    const url = typeof updateUrlSetting === 'string' ? updateUrlSetting.trim() : '';
    return {
        minBuild: Number.isFinite(minBuild) && minBuild > 0 ? minBuild : 0,
        updateUrl: /^https:\/\/\S+$/i.test(url) ? url : DEFAULT_APP_UPDATE_URL
    };
}

module.exports = { appVersionPolicy, DEFAULT_APP_UPDATE_URL };
