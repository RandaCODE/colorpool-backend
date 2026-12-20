/**
 * Preloaded into the throwaway servers the tests start:
 *
 *     node -r ./tests/notifications-stub.preload.cjs index.js
 *
 * Notifications live in Firestore, and a local server holds the real Firebase
 * credentials, so without this every test bet wrote "Bet Placed", "You Won" and
 * "Bet Result" documents into the live project under made-up player ids. This
 * swaps utils/notificationHelper for a stand-in that writes the same fields to
 * the local test database instead (collection test_notifications), where the
 * tests can read them and their cleanup deletes them with everything else.
 *
 * Like the real helper, a second notification with the same idempotencyKey for
 * the same player is dropped. Nothing is emitted over Socket.IO.
 *
 * It refuses to load unless the server was started in test mode, and writes
 * nothing unless the connected database is colorpool_test.
 */
if (process.env.NODE_ENV !== 'test' || process.env.ALLOW_TEST_HOOKS !== 'true') {
    throw new Error('notifications-stub.preload.cjs is only for test servers (NODE_ENV=test, ALLOW_TEST_HOOKS=true)');
}

const path = require('path');
const mongoose = require('mongoose');

const helperPath = require.resolve(path.join(__dirname, '..', 'utils', 'notificationHelper'));

async function createNotification(io, params = {}) {
    try {
        const { uid, body, message, idempotencyKey = null } = params;
        if (!uid || uid === 'user1') return null;
        const db = mongoose.connection.db;
        if (!db || db.databaseName !== 'colorpool_test') return null;
        const col = db.collection('test_notifications');
        const doc = { ...params, body: body || message || '', idempotencyKey, createdAt: new Date() };
        if (idempotencyKey) {
            await col.updateOne({ uid, idempotencyKey }, { $setOnInsert: doc }, { upsert: true });
            return idempotencyKey;
        }
        const r = await col.insertOne(doc);
        return String(r.insertedId);
    } catch (e) {
        console.error('[test notifications] ' + e.message);
        return null;
    }
}

require.cache[helperPath] = { id: helperPath, filename: helperPath, loaded: true, exports: { createNotification } };
console.log('[test notifications] notifications go to colorpool_test.test_notifications, not Firestore');
