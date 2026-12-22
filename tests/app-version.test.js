/**
 * APP VERSION: the "Update required" policy (GET /app-version)
 *
 * Part 1 checks how utils/appVersion.js reads the two settings as they may be
 * typed by hand into the configs collection.
 *
 * Part 2 starts a throwaway copy of the server on port 3111 against
 * colorpool_test, with min_app_build stored as the text "7" and an update
 * address that is not https, and asks the route without signing in, the way an
 * app does before anyone has logged in.
 *
 * The two settings are put back as they were. Notifications go to colorpool_test
 * (tests/notifications-stub.preload.cjs). The database is not dropped.
 *
 *     node tests/app-version.test.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { appVersionPolicy, DEFAULT_APP_UPDATE_URL } = require('../utils/appVersion');

const BACKEND = path.join(__dirname, '..');
const PORT = 3111;
const BASE = 'http://127.0.0.1:' + PORT;
const LOG = path.join(BACKEND, '_app-version.server.log');
const KEYS = ['min_app_build', 'app_update_url'];

let server = null;
let logFd = null;
let originals = null; // the two settings as they were, to put back
let failures = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, cond, detail) {
    if (cond) console.log('  PASS  ' + label);
    else { failures++; console.log('  FAIL  ' + label + (detail !== undefined ? '   got: ' + detail : '')); }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function part1() {
    console.log('\n  [1] Reading the settings');
    check('nothing set: no minimum, the default address',
        same(appVersionPolicy(undefined, undefined), { minBuild: 0, updateUrl: DEFAULT_APP_UPDATE_URL }), JSON.stringify(appVersionPolicy(undefined, undefined)));
    check('a number typed as text counts ("7" is 7), and an https address is used',
        same(appVersionPolicy('7', 'https://example.ng/get'), { minBuild: 7, updateUrl: 'https://example.ng/get' }), JSON.stringify(appVersionPolicy('7', 'https://example.ng/get')));
    check('a fraction is rounded down (3.9 is 3)', appVersionPolicy(3.9).minBuild === 3, appVersionPolicy(3.9).minBuild);
    const unreadable = ['abc', -2, 0, null, {}].map(v => appVersionPolicy(v).minBuild);
    check('unreadable, negative or zero means no minimum', unreadable.every(v => v === 0), JSON.stringify(unreadable));
    const unsafe = ['http://example.ng', 'javascript:alert(1)', 'https://a b', '', 42].map(u => appVersionPolicy(1, u).updateUrl);
    check('anything but a plain https address falls back to the default', unsafe.every(u => u === DEFAULT_APP_UPDATE_URL), JSON.stringify(unsafe));
    check('spaces around an address are trimmed',
        appVersionPolicy(1, ' https://colorpool.com.ng/download ').updateUrl === 'https://colorpool.com.ng/download', appVersionPolicy(1, ' https://colorpool.com.ng/download ').updateUrl);
}

async function waitForServer() {
    for (let i = 0; i < 90; i++) {
        try {
            const r = await fetch(BASE + '/ready');
            if (r.status === 200) return;
        } catch (e) { /* not listening yet */ }
        await sleep(1000);
    }
    throw new Error('the test server did not start within 90s (see ' + LOG + ')');
}

async function part2() {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const host = mongoose.connection.host;
    if (db.databaseName !== 'colorpool_test' || !['127.0.0.1', 'localhost'].includes(host)) {
        throw new Error('Refusing to run: this test writes settings and must target colorpool_test on localhost, not ' + db.databaseName + ' on ' + host);
    }
    console.log('\n  [2] The route (target: ' + db.databaseName + ' on ' + host + ')');
    const { Config } = require('../models');
    originals = await Config.find({ key: { $in: KEYS } }).lean();
    await Config.updateOne({ key: 'min_app_build' }, { $set: { value: '7' } }, { upsert: true });
    await Config.updateOne({ key: 'app_update_url' }, { $set: { value: 'http://insecure.example/get' } }, { upsert: true });

    logFd = fs.openSync(LOG, 'w');
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'notifications-stub.preload.cjs'), 'index.js'], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', ALLOW_TEST_HOOKS: 'true', PORT: String(PORT) },
        stdio: ['ignore', logFd, logFd]
    });
    await waitForServer();

    const res = await fetch(BASE + '/app-version');
    const body = await res.json().catch(() => ({}));
    check('answers without signing in', res.status === 200 && body.success === true, res.status + ' ' + JSON.stringify(body));
    check('carries only minBuild and updateUrl', same(Object.keys(body.data || {}).sort(), ['minBuild', 'updateUrl']), JSON.stringify(body.data));
    check('the stored "7" comes out as 7', body.data && body.data.minBuild === 7, body.data && body.data.minBuild);
    check('the http address is replaced by the default', body.data && body.data.updateUrl === DEFAULT_APP_UPDATE_URL, body.data && body.data.updateUrl);
}

async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(8000)]);
}

async function restore() {
    if (!originals) return;
    const { Config } = require('../models');
    for (const key of KEYS) {
        const was = originals.find(o => o.key === key);
        if (was) await Config.replaceOne({ _id: was._id }, was);
        else await Config.deleteOne({ key });
    }
}

(async () => {
    try {
        part1();
        await part2();
    } catch (e) {
        failures++;
        console.log('  ERROR  ' + e.message);
    } finally {
        await stopServer();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) { /* already closed */ } }
        try { await restore(); if (originals) console.log('\n  Stopped the test server and put both settings back'); }
        catch (e) { console.log('\n  Restoring the settings failed: ' + e.message); }
        if (mongoose.connection.readyState) await mongoose.disconnect();
        if (failures === 0) { try { fs.unlinkSync(LOG); } catch (e) { /* nothing to remove */ } }
        else if (fs.existsSync(LOG)) console.log('  Server log kept at ' + LOG);
        console.log(failures === 0 ? '\n  ALL PASSED\n' : '\n  ' + failures + ' FAILED\n');
        process.exit(failures === 0 ? 0 : 1);
    }
})();
