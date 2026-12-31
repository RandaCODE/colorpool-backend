const mongoose = require('mongoose');
const SupportTicket = require('./models/SupportTicket');
const TicketMessage = require('./models/TicketMessage');
const AdminNote = require('./models/AdminNote');

const campaignSchema = new mongoose.Schema({
  campaignId: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true },
  description: { type: String },
  bannerUrl: { type: String },
  type: {
    type: String,
    enum: ['DEPOSIT_BONUS', 'CASHBACK_BONUS', 'WEEKEND_BONUS', 'HOLIDAY_BONUS', 'REFERRAL_CAMPAIGN', 'TOURNAMENT_BONUS', 'LOYALTY_BONUS', 'PROMOTIONAL', 'BIRTHDAY', 'SEASONAL'],
    required: true
  },
  status: {
    type: String,
    enum: ['ACTIVE', 'SCHEDULED', 'ENDED', 'PAUSED', 'COMING_SOON', 'EXPIRED'],
    default: 'SCHEDULED'
  },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  rewardAmount: { type: Number, default: 0 }, // Kobo
  rewardType: { type: String, default: 'BONUS_WALLET' },
  eligibilityRules: {
    minDeposit: { type: Number, default: 0 },
    maxDeposit: { type: Number, default: 0 },
    minBets: { type: Number, default: 0 },
    registrationDateAfter: { type: Date },
    accountVerified: { type: Boolean, default: false },
    referralCount: { type: Number, default: 0 },
    birthdayClaimWindow: { type: Number, default: 0 } // Days before/after birthday
  },
  conversionRules: {
    wageringMultiplier: { type: Number, default: 0 }, // e.g., 3x bonus amount
    minRounds: { type: Number, default: 0 },
    minStake: { type: Number, default: 0 }, // Minimum total stake required
    expiryDays: { type: Number, default: 30 }
  },
  priority: { type: Number, default: 0 },
  maxClaims: { type: Number, default: 0 }, // 0 for unlimited
  currentClaims: { type: Number, default: 0 },
  termsAndConditions: { type: String },
  claimMethod: { type: String, enum: ['AUTO', 'CLAIM_BUTTON'], default: 'AUTO' },
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
});

const bonusSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  bonusType: { type: String, required: true },
  campaignId: { type: String, index: true },
  title: { type: String, required: true },
  description: { type: String },
  amount: { type: Number, required: true }, // Kobo
  status: {
    type: String,
    enum: ['AVAILABLE', 'CLAIMED', 'EXPIRED', 'COMING_SOON'],
    default: 'AVAILABLE'
  },
  // Conversion Tracking
  conversionStatus: {
    type: String,
    enum: ['LOCKED', 'IN_PROGRESS', 'READY_TO_CONVERT', 'CONVERTED', 'EXPIRED'],
    default: 'LOCKED'
  },
  wageringRequired: { type: Number, default: 0 },
  wageringAchieved: { type: Number, default: 0 },
  roundsRequired: { type: Number, default: 0 },
  roundsPlayed: { type: Number, default: 0 },
  conversionReference: { type: String, unique: true, sparse: true },
  dedupeKey: { type: String, unique: true, sparse: true }, // one award per player per bonus/campaign
  convertedAt: { type: Date },

  earnedAt: { type: Date, default: Date.now },
  claimedAt: { type: Date },
  expiresAt: { type: Date },
  transactionReference: { type: String, unique: true, sparse: true },
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
});

const referralHistorySchema = new mongoose.Schema({
  referrerId: { type: String, required: true, index: true },
  referredUserId: { type: String, required: true, unique: true },
  referredUsername: { type: String },
  status: {
    type: String,
    enum: ['INVITED', 'REGISTERED', 'FIRST_DEPOSIT_COMPLETED', 'GAMEPLAY_REQUIREMENT_COMPLETED', 'QUALIFIED', 'REWARD_PAID'],
    default: 'REGISTERED'
  },
  wagerVolume: { type: Number, default: 0 }, // Kobo
  qualified: { type: Boolean, default: false },
  rewardPending: { type: Boolean, default: false },
  rewardAmount: { type: Number, default: 0 },
  rewardPaid: { type: Boolean, default: false },
  rewardPaidAt: { type: Date },
  createdAt: { type: Date, default: Date.now }
});

const referralTransactionSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  referredUserId: { type: String },
  referredUsername: { type: String },
  amount: { type: Number, required: true }, // Kobo
  status: { type: String, default: 'success' },
  reason: { type: String, default: 'Referral Reward' },
  paidAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now }
});

const configSchema = new mongoose.Schema({
  key: { type: String, unique: true, required: true },
  value: mongoose.Schema.Types.Mixed,
  description: String,
  updatedAt: { type: Date, default: Date.now }
});

const userSchema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true },
  email: { type: String, default: "user@example.com" },
  balance: { type: Number, default: 0 },
  playStreak: { type: Number, default: 0 },
  lastBonusClaimTime: { type: Date, default: null },
  isFlagged: { type: Boolean, default: false },
  isAdmin: { type: Boolean, default: false },
  kycStatus: { type: String, enum: ['none', 'pending', 'verified', 'rejected'], default: 'none' },
  lastLogin: { type: Date, default: Date.now },
  totalDeposited: { type: Number, default: 0 },
  totalWithdrawn: { type: Number, default: 0 },
  totalWagered: { type: Number, default: 0 }, // Total global wager volume (Kobo)
  isWithdrawalRestricted: { type: Boolean, default: false },
  withdrawalRestrictionReason: { type: String },
  // The name and date of birth withdrawals are checked against, locked when an
  // admin approves the player's first withdrawal (utils/payoutIdentity.js).
  // Until then they come from Personal details in the app.
  payoutIdentity: {
    firstName: String,
    lastName: String,
    dob: String,
    lockedAt: { type: Date, default: null }
  },
  // The bank's answer for the last account the player checked, reused for a
  // week so saving an account and withdrawing to it asks the bank once.
  payoutAccount: {
    accountNumber: String,
    bankCode: String,
    bankName: String,
    accountName: String,          // as the bank gives it
    nameCheck: String,            // 'match' | 'partial' | 'unchecked'
    checkedAt: Date
  },
  stats: {
    totalBets: { type: Number, default: 0 },
    totalWins: { type: Number, default: 0 }
  },
  createdAt: { type: Date, default: Date.now },

  // Referral Fields
  referralCode: { type: String, unique: true, sparse: true, index: true },
  referredBy: { type: String, index: true },
  referralStatus: { type: String, default: 'REGISTERED' },
  totalReferrals: { type: Number, default: 0 },
  qualifiedReferrals: { type: Number, default: 0 },
  pendingReferrals: { type: Number, default: 0 },
  referralWallet: { type: Number, default: 0 }, // Dedicated Referral Wallet (Kobo)
  totalReferralEarnings: { type: Number, default: 0 },
  pendingReferralRewards: { type: Number, default: 0 },
  qualifiedReferralRewards: { type: Number, default: 0 },

  // Free Bet Fields
  //
  // The referral reward is paid as a free bet, never as cash. freeBetBalance is
  // spendable only as a stake (see POST /bet): a winning free bet pays the profit
  // alone and the stake is consumed whatever the result, so this balance can never
  // reach the main balance except as winnings. Kobo, like every other money field.
  //
  // freeBetExpiresAt is enforced inside the /bet update query rather than by a
  // sweep job, so an expired balance is simply unspendable. Nothing scheduled can
  // fail and leave it claimable.
  freeBetBalance: { type: Number, default: 0 },       // KOBO, spendable now
  freeBetExpiresAt: { type: Date, default: null },
  totalFreeBetGranted: { type: Number, default: 0 },  // KOBO, lifetime
  totalFreeBetWinnings: { type: Number, default: 0 }, // KOBO, lifetime

  // Bonus Fields
  bonusWallet: { type: Number, default: 0 },
  totalBonusEarned: { type: Number, default: 0 },
  totalClaimedBonuses: { type: Number, default: 0 },

  // Responsible gambling (utils/responsibleGaming.js), set by the player only.
  // Deposit limits in kobo per rolling 24 hours, 7 days and 30 days (null = no
  // limit); pending holds raises and removals that wait 24 hours, as
  // { daily: { value, effectiveAt }, ... }. A break or self-exclusion stops
  // deposits and bets until excludedUntil, or for good if excludedPermanently.
  rg: {
    limits: {
      daily: { type: Number, default: null },
      weekly: { type: Number, default: null },
      monthly: { type: Number, default: null }
    },
    pending: { type: mongoose.Schema.Types.Mixed, default: undefined },
    limitsUpdatedAt: { type: Date, default: null },
    excludedUntil: { type: Date, default: null },
    excludedPermanently: { type: Boolean, default: false },
    exclusionKind: { type: String, enum: ['break', 'self_exclusion', null], default: null },
    exclusionStartedAt: { type: Date, default: null },
    reminderMinutes: { type: Number, default: 0 },
    adultConfirmedAt: { type: Date, default: null }
  }
});

const betSchema = new mongoose.Schema({
  userId: { type: String, index: true },
  // Display name shown in the live bets feed. Without this field Mongoose silently dropped the
  // username on save, so every bet appeared as "Unknown".
  username: { type: String, default: 'Player' },
  roundId: { type: String, index: true },
  color: String,
  amount: { type: Number, required: true }, // KOBO
  // Funded from the player's freeBetBalance rather than their cash balance.
  // Settlement pays (amount * multiplier) - amount for one of these, so the stake
  // is never returned. No bet written before this field existed carries it, which
  // is what makes the settlement branch it guards unreachable for historic bets.
  isFreeBet: { type: Boolean, default: false },
  transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
  settled: { type: Boolean, default: false, index: true },
  result: { type: String, enum: ['WON', 'LOST', 'PENDING'], default: 'PENDING' },
  payout: { type: Number, default: 0 },
  outboxStatus: { type: String, enum: ['PENDING', 'SUCCESS', 'RETIRED'], default: 'PENDING' },
  time: { type: Date, default: Date.now }
});

betSchema.index({ userId: 1, time: -1 });
betSchema.index({ roundId: 1, settled: 1 });
betSchema.index({ outboxStatus: 1 });
// The weekly leaderboard counts a week's bets (utils/promotions.js).
betSchema.index({ time: 1 });

// A withdrawal's payment into the player's bank (utils/payouts.js explains
// the states). v counts the changes, so two updates can never both act on the
// same version. references keeps every Paystack reference used for it, so a
// late webhook for an earlier attempt still finds the withdrawal.
const bankPayoutEventSchema = new mongoose.Schema({
  at: Date,
  by: String,      // an admin's uid, 'paystack' or 'server'
  byName: String,  // the admin's email, for reading
  event: String,
  note: String
}, { _id: false });

const bankPayoutSchema = new mongoose.Schema({
  state: String,
  v: Number,
  attempt: Number,
  reference: String,
  references: { type: [String], default: undefined },
  recipientCode: String,
  transferCode: String,
  paystackStatus: String,
  message: String,   // Paystack's last word on a problem, for the admin
  alert: String,     // something an admin must look at in Paystack
  sentAt: Date,
  paidAt: Date,
  updatedAt: Date,
  history: { type: [bankPayoutEventSchema], default: undefined }
}, { _id: false });

const transactionSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  // type: 'bet', 'win', 'deposit', 'withdrawal', 'bonus'
  type: { type: String, required: true, index: true },
  amount: { type: Number, required: true },
  payout: { type: Number, default: 0 }, // Added for easy history retrieval
  // Set on a stake funded from freeBetBalance. amount still carries the stake, so
  // the idempotency replay check in /bet keeps comparing like with like, but no
  // cash left the main balance - balanceAfter is unchanged from before the bet.
  isFreeBet: { type: Boolean, default: false },
  balanceAfter: { type: Number },
  description: { type: String },
  // On a 'free_bet' row given by a promotion (utils/promotions.js):
  // 'first_deposit' or 'leaderboard'. The admin's cost figures add these up.
  promo: { type: String },
  // 'rejected': a withdrawal an admin turned down (its money is refunded in a
  // separate 'refund' row). Without it in this list the reject could not be saved.
  // 'processing': a withdrawal an admin approved whose money is on its way
  // through Paystack (utils/payouts.js); 'success' once it has arrived.
  status: { type: String, enum: ['pending', 'processing', 'success', 'failed', 'rejected'], default: 'success' },
  // Set by the admin routes: who approved or rejected a withdrawal, or made a
  // balance adjustment, when, and the note they gave. Without these fields
  // Mongoose dropped the values silently.
  adminNotes: { type: String },
  processedBy: { type: String },
  processedAt: { type: Date },
  reference: { type: String, unique: true, sparse: true }, // For Paystack
  bankDetails: {
    accountNumber: String,
    bankName: String,
    bankCode: String,
    // On a withdrawal: the bank's name for the account when it could be asked,
    // otherwise what the app sent.
    accountName: String,
    // How that name compared with the player's (utils/payoutIdentity.js):
    // 'match', 'partial' (for the admin to decide) or 'unchecked' (the bank
    // could not be asked). Missing on withdrawals made before the check.
    nameCheck: String
  },
  // The name and date of birth a withdrawal was checked against. Approving it
  // locks them on the player if they are not locked yet.
  payoutIdentity: {
    firstName: String,
    lastName: String,
    dob: String
  },
  // On a withdrawal an admin has acted on: the payment into the player's bank
  // through Paystack (utils/payouts.js), and every step of it for the audit
  // trail. Absent on everything else, bets included.
  bankPayout: { type: bankPayoutSchema, default: undefined },
  // Game Context
  roundId: { type: String, index: true },
  winningColor: { type: String },
  userColor: { type: String },
  idempotencyKey: { type: String },
  createdAt: { type: Date, default: Date.now, index: true }
});

transactionSchema.index({ userId: 1, createdAt: -1 });
transactionSchema.index({ status: 1, type: 1 });
transactionSchema.index({ 'bankDetails.accountNumber': 1, type: 1 }, { sparse: true });
// Finding a withdrawal from a Paystack reference (webhooks, approval requests),
// and the ones still on their way (utils/payouts.js reconcileOnce).
transactionSchema.index({ 'bankPayout.references': 1 }, { sparse: true });
transactionSchema.index({ 'bankPayout.state': 1, 'bankPayout.updatedAt': 1 }, { sparse: true });
transactionSchema.index(
  { userId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      idempotencyKey: { $type: "string" }
    }
  }
);

// Money the owner takes out of the Paystack balance into the business's own
// bank account (utils/ownerPayouts.js). The account comes from the server's
// settings, never from the admin app. Kept apart from players' transactions,
// so no player figure counts it.
const ownerPayoutSchema = new mongoose.Schema({
  amount: { type: Number, required: true }, // KOBO
  notes: String,
  destination: { bankCode: String, bankName: String, accountNumber: String, accountName: String },
  // The figures the amount was checked against when it was asked for (kobo).
  checkedAgainst: { paystackBalance: Number, owedToPlayers: Number, available: Number },
  requestedBy: { uid: String, name: String },
  // true while not finished; a unique index lets only one be open at a time.
  open: { type: Boolean, default: undefined },
  bankPayout: { type: bankPayoutSchema, required: true },
  createdAt: { type: Date, default: Date.now }
});
ownerPayoutSchema.index({ open: 1 }, { unique: true, partialFilterExpression: { open: true } });
ownerPayoutSchema.index({ 'bankPayout.references': 1 });
ownerPayoutSchema.index({ 'bankPayout.state': 1, 'bankPayout.updatedAt': 1 });
ownerPayoutSchema.index({ createdAt: -1 });

// One per finished week of the weekly leaderboard (utils/promotions.js): who
// won what. weekId is unique, so a week's prizes can only ever be given once,
// however many servers try. 'skipped': the leaderboard was off when it ended.
const leaderboardAwardSchema = new mongoose.Schema({
  weekId: { type: String, required: true, unique: true }, // the Monday, Nigeria time: '2026-12-28'
  startsAt: Date,
  endsAt: Date,
  status: { type: String, enum: ['paid', 'skipped'], default: 'paid' },
  reason: String,
  minStake: Number, // KOBO
  winners: [{
    _id: false,
    rank: Number,
    userId: String,
    username: String,
    entries: Number,
    prize: Number   // KOBO, paid as a free bet
  }],
  totalPrize: { type: Number, default: 0 }, // KOBO
  createdAt: { type: Date, default: Date.now }
});
leaderboardAwardSchema.index({ endsAt: -1 });

const roundSchema = new mongoose.Schema({
  roundId: { type: String, unique: true, index: true },
  winner: String, // Keeping existing field
  winningColor: String, // Audit field
  serverSeed: String,
  serverSeedHash: String,
  clientSeed: String,
  totalPool: { type: Number, default: 0 }, // KOBO
  greenPool: { type: Number, default: 0 }, // KOBO
  purplePool: { type: Number, default: 0 }, // KOBO
  bluePool: { type: Number, default: 0 }, // KOBO
  totalPayout: { type: Number, default: 0 }, // KOBO
  // The share of totalPool that was staked with free bets. No cash came in for it,
  // so house profit is totalPool - freeBetStake - totalPayout. The pool figures
  // above stay as wagering volume, which is what the live pool display means.
  freeBetStake: { type: Number, default: 0 }, // KOBO
  houseProfit: { type: Number, default: 0 }, // KOBO
  houseEdge: { type: Number, default: 0 }, // Percentage
  isForced: { type: Boolean, default: false },
  forcedBy: String,
  forcedAt: Date,
  forcedReason: String,
  forcedWinner: String,
  playerCount: { type: Number, default: 0 },
  colorStats: {
    green: { players: { type: Number, default: 0 }, amount: { type: Number, default: 0 } },
    purple: { players: { type: Number, default: 0 }, amount: { type: Number, default: 0 } },
    blue: { players: { type: Number, default: 0 }, amount: { type: Number, default: 0 } }
  },
  winningPlayers: [{
    username: String,
    userId: String,
    betAmount: Number, // KOBO
    winningAmount: Number // KOBO
  }],
  losingPlayers: [{
    username: String,
    userId: String,
    color: String,
    betAmount: Number // KOBO
  }],
  timeline: {
    startedAt: { type: Date, default: Date.now },
    lockedAt: Date,
    resultAt: Date,
    completedAt: Date
  },
  riskSnapshot: {
    green: Number, // KOBO (Exposure)
    purple: Number, // KOBO
    blue: Number // KOBO
  },
  settlementMasterId: String,
  settlementEpoch: Number,
  settledAt: Date,
  runId: String,
  createdAt: { type: Date, default: Date.now, index: true }
});

roundSchema.index({ createdAt: -1 });
roundSchema.index({ winner: 1 });
roundSchema.index({ winningColor: 1 });
roundSchema.index({ isForced: 1 });

const masterControlSchema = new mongoose.Schema({
  key: { type: String, default: "active_master", unique: true },
  epoch: { type: Number, default: 0, required: true },
  masterInstanceId: { type: String, required: true },
  leaseExpiresAt: { type: Date, required: true },
  updatedAt: { type: Date, default: Date.now }
});

const activeRoundSchema = new mongoose.Schema({
  roundId: { type: String, required: true, unique: true, index: true },
  activeSlot: { type: String, default: "active" },
  status: { type: String, enum: ['betting', 'locked', 'result', 'completed'], default: 'betting', index: true },
  settlementStatus: { type: String, enum: ['PENDING', 'PROCESSING', 'COMPLETED'], default: 'PENDING', index: true },
  settlementOwnerId: { type: String },
  settlementLeaseExpiresAt: { type: Date },
  fencingEpoch: { type: Number, default: 0 },
  startedAtMs: { type: Number, required: true },
  lockAtMs: { type: Number, required: true },
  resultAtMs: { type: Number, required: true },
  endsAtMs: { type: Number, required: true },
  lockAtDate: { type: Date, required: true, index: true },
  betCount: { type: Number, default: 0 },
  totalWageredKobo: { type: Number, default: 0 },
  winner: { type: String },
  serverSeed: { type: String },
  serverSeedHash: { type: String },
  clientSeed: { type: String },
  stateVersion: { type: Number, default: 1 },
  createdAt: { type: Date, default: Date.now }
});

activeRoundSchema.index({ activeSlot: 1 }, { unique: true, sparse: true });

const globalStateSchema = new mongoose.Schema({
    key: { type: String, default: "current" },
    roundId: String,
    time: { type: Number, default: 30 },
    status: { type: String, default: "betting" },
    bettingLocked: { type: Boolean, default: false },
    lastWinner: String,
    serverSeed: String,
    serverSeedHash: String,
    clientSeed: String,
    pools: {
        green: { type: Number, default: 0 },
        purple: { type: Number, default: 0 },
        blue: { type: Number, default: 0 }
    }
});

module.exports = {
  User: mongoose.model('User', userSchema),
  Bet: mongoose.model('Bet', betSchema),
  Transaction: mongoose.model('Transaction', transactionSchema),
  GlobalState: mongoose.model('GlobalState', globalStateSchema),
  Round: mongoose.model('Round', roundSchema),
  ActiveRound: mongoose.model('ActiveRound', activeRoundSchema),
  MasterControl: mongoose.model('MasterControl', masterControlSchema),
  Config: mongoose.model('Config', configSchema),
  Campaign: mongoose.model('Campaign', campaignSchema),
  Bonus: mongoose.model('Bonus', bonusSchema),
  ReferralHistory: mongoose.model('ReferralHistory', referralHistorySchema),
  ReferralTransaction: mongoose.model('ReferralTransaction', referralTransactionSchema),
  OwnerPayout: mongoose.model('OwnerPayout', ownerPayoutSchema),
  LeaderboardAward: mongoose.model('LeaderboardAward', leaderboardAwardSchema),
  SupportTicket,
  TicketMessage,
  AdminNote
};
