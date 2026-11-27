const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const start = source.indexOf('async function verifyMasterControlWrite(session) {');
assert.notEqual(start, -1, 'Production fencing function must exist');
const endMatch = /\r?\n}\r?\n/.exec(source.slice(start));
assert.ok(endMatch, 'Production fencing function must be complete');
const implementation = source.slice(start, start + endMatch.index + endMatch[0].length);

assert.match(implementation, /masterInstanceId:\s*INSTANCE_ID/, 'Writes must match the owning instance');
assert.match(implementation, /epoch:\s*myFencingEpoch/, 'Writes must match the exact fencing epoch');
assert.match(implementation, /leaseExpiresAt:\s*\{\s*\$gt:\s*now\s*\}/, 'Writes must require an unexpired lease');
assert.match(implementation, /Fenced out: Stale master attempted protected write/, 'A failed ownership check must reject the transaction');
assert.doesNotMatch(implementation, /\$lte|upsert\s*:\s*true|\$set\s*:\s*\{[^}]*epoch\s*:/s, 'Protected writes must not reclaim expired leases or rewrite the fencing epoch');

console.log('PASS: current owner, exact epoch, and unexpired lease are required.');
console.log('PASS: stale/expired instances cannot reclaim or rewrite the fencing epoch inside a protected write.');
