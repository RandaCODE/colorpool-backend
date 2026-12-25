// Players' identity checks (KYC) as the app stores them: it uploads the photos
// to Firebase Storage and writes them, with status 'pending', under kyc in the
// player's Firestore record users/{uid}.
//
// The admin app used to read and change those records itself. Withdrawals are
// decided here, from the player's record in MongoDB, which nothing ever
// updated, so every withdrawal was refused even after an approval. Now the
// admin app goes through this server (the /admin/kyc routes in index.js), and
// a review updates both records.
//
// Kept in its own module so the tests can put a stand-in in its place
// (tests/kyc-store-stub.preload.cjs) and never touch the live Firestore.
const admin = require('firebase-admin');

const KYC_STATUSES = ['pending', 'verified', 'rejected'];
const LIST_LIMIT = 500;

const users = () => admin.firestore().collection('users');

// Firestore Timestamps become ISO strings, which JSON carries.
function iso(value) {
    if (!value) return null;
    if (typeof value.toDate === 'function') return value.toDate().toISOString();
    if (value instanceof Date) return value.toISOString();
    return typeof value === 'string' ? value : null;
}

const text = v => (typeof v === 'string' ? v : (v == null ? null : String(v)));

// The fields the admin KYC screens show, and nothing else from the record.
function shapeKycRecord(uid, data) {
    const d = data || {};
    const k = d.kyc || {};
    return {
        uid,
        firstName: text(d.firstName),
        lastName: text(d.lastName),
        email: text(d.email),
        phoneNumber: text(d.phoneNumber),
        photoUrl: text(d.photoUrl),
        dob: text(d.dob),
        address: text(d.address),
        city: text(d.city),
        state: text(d.state),
        country: text(d.country),
        kyc: {
            idType: text(k.idType),
            frontImage: text(k.frontImage),
            backImage: text(k.backImage),
            selfieUrl: text(k.selfieUrl),
            status: text(k.status),
            submittedAt: iso(k.submittedAt),
            reviewedAt: iso(k.reviewedAt),
            reviewedBy: text(k.reviewedBy),
            rejectionReason: text(k.rejectionReason)
        }
    };
}

// Newest first, as the admin app listed them: by submission while pending,
// by review once reviewed. Sorted here rather than in the query, which would
// need a composite index in Firestore.
function sortKycRecords(records, status) {
    const key = status === 'pending' ? 'submittedAt' : 'reviewedAt';
    return records.sort((a, b) => String(b.kyc[key] || '').localeCompare(String(a.kyc[key] || '')));
}

async function listKyc(status) {
    const snap = await users().where('kyc.status', '==', status).limit(LIST_LIMIT).get();
    return sortKycRecords(snap.docs.map(doc => shapeKycRecord(doc.id, doc.data())), status);
}

async function getKyc(uid) {
    const doc = await users().doc(uid).get();
    return doc.exists ? shapeKycRecord(doc.id, doc.data()) : null;
}

// review: { status: 'verified' | 'rejected', reviewedBy, rejectionReason }
// Fails if the player has no Firestore record, rather than creating one.
async function writeKycReview(uid, review) {
    const { FieldValue } = admin.firestore;
    await users().doc(uid).update({
        'kyc.status': review.status,
        kycStatus: review.status,
        'kyc.reviewedAt': FieldValue.serverTimestamp(),
        'kyc.reviewedBy': review.reviewedBy,
        'kyc.rejectionReason': review.status === 'rejected' ? review.rejectionReason : FieldValue.delete()
    });
}

// The name and date of birth from Personal details, which a withdrawal is
// checked against until they are locked (utils/payoutIdentity.js). Empty for a
// player with no record.
async function getPayoutProfile(uid) {
    const doc = await users().doc(uid).get();
    const d = doc.exists ? doc.data() : {};
    return { firstName: text(d.firstName) || '', lastName: text(d.lastName) || '', dob: text(d.dob) || '' };
}

// identity: { firstName, lastName, dob } once a withdrawal to that name is
// approved, so the app shows them as fixed; null when support unlocks them.
// Merged, so the rest of the record is left as it is.
async function writePayoutLock(uid, identity) {
    if (identity) {
        await users().doc(uid).set({ firstName: identity.firstName, lastName: identity.lastName, dob: identity.dob, nameLocked: true }, { merge: true });
    } else {
        await users().doc(uid).set({ nameLocked: false }, { merge: true });
    }
}

module.exports = { KYC_STATUSES, listKyc, getKyc, writeKycReview, shapeKycRecord, sortKycRecords, getPayoutProfile, writePayoutLock };
