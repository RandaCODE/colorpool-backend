/**
 * STAGE 2B: SAFE TRANSACTION INDEX MIGRATION SCRIPT
 * Safely migrates global idempotencyKey unique index to a partial compound unique index on { userId: 1, idempotencyKey: 1 }.
 */

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const mongoose = require('mongoose');

async function runMigration() {
    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) {
        throw new Error("FATAL: MONGO_URI environment variable is missing. No automatic fallback permitted.");
    }

    try {
        console.log("Connecting to MongoDB for safe index migration...");
        await mongoose.connect(mongoUri);
        const db = mongoose.connection.db;
        const dbName = db.databaseName;
        const host = mongoose.connection.host;

        // 1. Safety Checks (Database name & local host)
        if (dbName !== 'colorpool_test') {
            throw new Error(`FATAL: Safety check failed! Target database must be 'colorpool_test'. Connected to '${dbName}'. Aborting.`);
        }

        if (!['127.0.0.1', 'localhost'].includes(host)) {
            throw new Error(`FATAL: Safety check failed! Connected host must be '127.0.0.1' or 'localhost'. Connected to '${host}'. Aborting.`);
        }

        console.log(`✅ Safe database target confirmed: ${dbName} on ${host}`);

        const collection = db.collection('transactions');
        const existingIndexesBefore = await collection.indexes();
        const indexNamesBefore = new Set(existingIndexesBefore.map(idx => idx.name));
        console.log("Existing Transaction indexes:", Array.from(indexNamesBefore));

        // 2. Duplicate detection across all transaction types where idempotencyKey is a string
        console.log("Checking for any existing duplicate idempotency keys within the same user across all transaction types...");
        const duplicates = await collection.aggregate([
            {
                $match: {
                    idempotencyKey: { $type: "string" }
                }
            },
            {
                $group: {
                    _id: { userId: "$userId", idempotencyKey: "$idempotencyKey" },
                    count: { $sum: 1 },
                    ids: { $push: "$_id" }
                }
            },
            {
                $match: {
                    count: { $gt: 1 }
                }
            }
        ]).toArray();

        if (duplicates.length > 0) {
            console.error("❌ Duplicate idempotency keys found within the same user:", duplicates);
            throw new Error("FATAL: Cannot create unique compound index because duplicate idempotency keys exist for the same user.");
        }
        console.log("✅ No duplicate user-scoped idempotency keys found.");

        // 3. Create the new compound partial unique index FIRST
        console.log("Creating new partial unique compound index on { userId: 1, idempotencyKey: 1 }...");
        try {
            await collection.createIndex(
                { userId: 1, idempotencyKey: 1 },
                {
                    unique: true,
                    partialFilterExpression: {
                        idempotencyKey: { $type: "string" }
                    },
                    name: "userId_1_idempotencyKey_1"
                }
            );
        } catch (createErr) {
            throw new Error(`FATAL: Failed to create new compound index: ${createErr.message}. Preserving old index.`);
        }

        // 4. Verify that the new index exists and has the correct key and partial filter
        const indexesAfterCreation = await collection.indexes();
        const newIdx = indexesAfterCreation.find(idx => idx.name === 'userId_1_idempotencyKey_1');
        if (!newIdx || !newIdx.unique || !newIdx.partialFilterExpression || newIdx.partialFilterExpression.idempotencyKey?.$type !== "string" || JSON.stringify(newIdx.key) !== JSON.stringify({ userId: 1, idempotencyKey: 1 })) {
            throw new Error("FATAL: New index verification failed (missing, non-unique, incorrect key pattern, or incorrect partial filter). Aborting without dropping old index.");
        }
        console.log("✅ New index successfully created and verified.");

        // 5. Only then drop the old global index 'idempotencyKey_1' if it exists
        const hasOldIndex = indexNamesBefore.has('idempotencyKey_1');
        if (hasOldIndex) {
            console.log("Dropping legacy global unique index 'idempotencyKey_1'...");
            await collection.dropIndex('idempotencyKey_1');
            console.log("✅ Successfully dropped legacy index 'idempotencyKey_1'.");
        } else {
            console.log("Legacy index 'idempotencyKey_1' not present.");
        }

        // 6. Final Comprehensive Verification Assertions
        const finalIndexes = await collection.indexes();
        const finalIndexNames = new Set(finalIndexes.map(idx => idx.name));

        const finalNewIdx = finalIndexes.find(idx => idx.name === 'userId_1_idempotencyKey_1');
        if (!finalNewIdx || !finalNewIdx.unique || JSON.stringify(finalNewIdx.key) !== JSON.stringify({ userId: 1, idempotencyKey: 1 }) || finalNewIdx.partialFilterExpression?.idempotencyKey?.$type !== "string") {
            throw new Error("FATAL: Final verification failed for userId_1_idempotencyKey_1.");
        }

        if (finalIndexNames.has('idempotencyKey_1')) {
            throw new Error("FATAL: Legacy index 'idempotencyKey_1' is still present after drop.");
        }

        for (const idxName of indexNamesBefore) {
            if (idxName !== 'idempotencyKey_1' && !finalIndexNames.has(idxName)) {
                throw new Error(`FATAL: Unrelated pre-existing index '${idxName}' is missing after migration.`);
            }
        }

        console.log("\nFinal Transaction indexes verification:");
        finalIndexes.forEach(idx => {
            console.log(`- Index Name: ${idx.name}, Key: ${JSON.stringify(idx.key)}, Unique: ${!!idx.unique}, PartialFilter: ${JSON.stringify(idx.partialFilterExpression || {})}`);
        });

        console.log("\n🎉 Safe index migration completed successfully with full verification!");
    } finally {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
            console.log("Disconnected from MongoDB.");
        }
    }
}

runMigration().catch(err => {
    console.error("\n❌ MIGRATION FAILED:");
    console.error(err.message || err);
    process.exitCode = 1;
});
