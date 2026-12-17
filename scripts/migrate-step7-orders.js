/**
 * Idempotent migration for Step 7:
 * 1. Deduplicates any existing orders that share the same orderNumber.
 * 2. Initializes the atomic Counter ("orderNumber") above the highest QB number.
 * 3. Syncs Order indexes (unique orderNumber, { userId: 1, createdAt: -1 }, partial idempotencyKey).
 *
 * Run once before restarting the server on an existing DB:
 *   node scripts/migrate-step7-orders.js
 */
const mongoose = require('mongoose');
const config = require('../src/config');
const Order = require('../src/models/order.model');
const Counter = require('../src/models/counter.model');

async function main() {
  await mongoose.connect(config.mongoUri);

  // Find highest existing QB<number>
  const [count, latest] = await Promise.all([
    Order.countDocuments(),
    Order.findOne({ orderNumber: /^QB\d+$/ }).sort({ _id: -1 }).select('orderNumber').lean(),
  ]);
  const latestNum = latest ? Number(latest.orderNumber.slice(2)) : 100000;
  let nextSeq = Math.max(100000 + count, Number.isFinite(latestNum) ? latestNum : 100000) + 100;

  // Deduplicate any existing duplicate orderNumber values (e.g. from pre-fix concurrent runs)
  const dups = await Order.aggregate([
    { $group: { _id: '$orderNumber', ids: { $push: '$_id' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]);

  let fixed = 0;
  for (const d of dups) {
    // Keep the first doc as-is, reassign subsequent duplicates
    for (const dupId of d.ids.slice(1)) {
      nextSeq++;
      await Order.updateOne({ _id: dupId }, { $set: { orderNumber: `QB${nextSeq}` } });
      fixed++;
    }
  }

  await Counter.findOneAndUpdate(
    { _id: 'orderNumber' },
    { $max: { seq: nextSeq } },
    { upsert: true, new: true },
  );

  await Order.syncIndexes();
  console.log('Step 7 migration complete:', {
    duplicateGroupsFound: dups.length,
    ordersReassigned: fixed,
    counterSeq: nextSeq,
  });

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
