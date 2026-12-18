/**
 * Idempotent migration for Phase 1e:
 * Syncs indexes on LedgerEntry ({ orderId: 1 }, { vendorId: 1, createdAt: -1 })
 * and WalletTransaction ({ userId: 1, createdAt: -1 }, { orderId: 1, reason: 1 }).
 *
 * Run once on an existing database:
 *   node scripts/migrate-phase1e-ledger-wallet-indexes.js
 */
const mongoose = require('mongoose');
const config = require('../src/config');
const LedgerEntry = require('../src/models/ledger-entry.model');
const WalletTransaction = require('../src/models/wallet-transaction.model');

async function main() {
  await mongoose.connect(config.mongoUri);
  await Promise.all([LedgerEntry.syncIndexes(), WalletTransaction.syncIndexes()]);

  const [ledgerIndexes, walletIndexes] = await Promise.all([
    LedgerEntry.collection.indexes(),
    WalletTransaction.collection.indexes(),
  ]);
  console.log('Phase 1e index migration complete:', {
    ledgerIndexes: ledgerIndexes.map((i) => i.name),
    walletIndexes: walletIndexes.map((i) => i.name),
  });
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
