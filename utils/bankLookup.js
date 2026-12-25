// Who owns a Nigerian bank account, asked of the bank through Paystack's
// account resolution (GET /bank/resolve). A withdrawal is paid only into an
// account in the player's own name, and the name has to come from the bank:
// the player typing it proves nothing.
//
// Every account is tied to a BVN, so the bank has already checked who its
// holder is. Comparing that name with the player's is what lets withdrawals
// go ahead without an ID card until large amounts (see utils/payoutIdentity.js).
//
// Kept in its own module so the tests can put a stand-in in its place
// (tests/bank-lookup-stub.preload.cjs) and never call Paystack.
const axios = require('axios');

const paystack = axios.create({ baseURL: 'https://api.paystack.co', timeout: 15000 });

// What Paystack says when the account or the bank code is wrong. Any other
// refusal (a limit, a key problem) is not the player's mistake, so it counts
// as "could not ask" and the withdrawal goes to the admin unchecked.
const WRONG_DETAILS_RE = /could not resolve|account number|invalid account|bank code|unknown bank|invalid bank/i;
const NOT_THEIR_FAULT_RE = /limit|exceed|too many|key|authori[sz]/i;

// Resolves to one of:
//   { status: 'found', accountName }   the bank's name for the account
//   { status: 'not_found' }            no such account number at that bank
//   { status: 'unavailable', reason }  Paystack could not be asked or did not answer
async function resolveAccount(accountNumber, bankCode) {
    // A test server never asks Paystack, even with a key in its settings.
    if (process.env.NODE_ENV === 'test') return { status: 'unavailable', reason: 'bank lookups are off in tests' };
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key) return { status: 'unavailable', reason: 'PAYSTACK_SECRET_KEY is not set' };
    try {
        const r = await paystack.get('/bank/resolve', {
            params: { account_number: accountNumber, bank_code: bankCode },
            headers: { Authorization: `Bearer ${key}` }
        });
        const name = r.data && r.data.data && r.data.data.account_name;
        if (r.data && r.data.status === true && typeof name === 'string' && name.trim()) {
            return { status: 'found', accountName: name.trim().replace(/\s+/g, ' ') };
        }
        return { status: 'unavailable', reason: 'Paystack answered without a name' };
    } catch (e) {
        const code = e.response && e.response.status;
        const message = String((e.response && e.response.data && e.response.data.message) || '');
        // 422: the number does not exist at that bank. 400: a bank code
        // Paystack does not know. Both only when the message says so.
        if ((code === 422 || code === 400) && !NOT_THEIR_FAULT_RE.test(message)
            && (code === 422 || WRONG_DETAILS_RE.test(message))) {
            return { status: 'not_found' };
        }
        return { status: 'unavailable', reason: code ? `Paystack HTTP ${code}${message ? ': ' + message.slice(0, 120) : ''}` : (e.code || e.message) };
    }
}

// The Nigerian banks Paystack can look accounts up at, as [{ name, code }]
// sorted by name. The app offers these, so a bank's code is always the one
// resolveAccount expects. Kept for 12 hours; a failed refresh keeps the last
// list. Null when Paystack cannot be asked: the app keeps its own short list.
const BANK_LIST_TTL_MS = 12 * 60 * 60 * 1000;
let bankListCache = null; // { banks, at }
let bankListLoading = null;

async function fetchBankList(key) {
    const byCode = new Map();
    let next = null;
    for (let page = 0; page < 10; page++) {
        const params = { country: 'nigeria', currency: 'NGN', use_cursor: true, perPage: 100 };
        if (next) params.next = next;
        const r = await paystack.get('/bank', { params, headers: { Authorization: `Bearer ${key}` } });
        const rows = r.data && Array.isArray(r.data.data) ? r.data.data : [];
        for (const b of rows) {
            if (!b || b.active === false || b.is_deleted === true) continue;
            if (typeof b.name !== 'string' || !b.name.trim() || typeof b.code !== 'string' || !b.code.trim()) continue;
            if (!byCode.has(b.code)) byCode.set(b.code, { name: b.name.trim(), code: b.code.trim() });
        }
        next = r.data && r.data.meta && r.data.meta.next;
        if (!next) break;
    }
    return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function listBanks() {
    if (process.env.NODE_ENV === 'test') return null;
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key) return null;
    if (bankListCache && Date.now() - bankListCache.at < BANK_LIST_TTL_MS) return bankListCache.banks;
    if (!bankListLoading) {
        bankListLoading = fetchBankList(key)
            .then(banks => { if (banks.length) bankListCache = { banks, at: Date.now() }; return banks; })
            .catch(err => { console.error('[bankLookup] could not load the bank list:', err.message); return null; })
            .finally(() => { bankListLoading = null; });
    }
    const banks = await bankListLoading;
    if (banks && banks.length) return banks;
    return bankListCache ? bankListCache.banks : null;
}

module.exports = { resolveAccount, listBanks };
