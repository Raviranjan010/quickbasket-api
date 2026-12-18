/**
 * Prints MongoDB explain("executionStats") for the 5 main read queries.
 * Supports both MongoDB 7 classic plans and MongoDB 8.x SBE (explainVersion 2) plans.
 * Usage:
 *   node scripts/explain.js --mode before
 *   node scripts/explain.js --mode after
 */
const mongoose = require('mongoose');
const config = require('../src/config');

const modeArgIdx = process.argv.indexOf('--mode');
const mode = modeArgIdx >= 0 ? process.argv[modeArgIdx + 1] : 'after';

function findStage(plan) {
  if (!plan || typeof plan !== 'object') return 'UNKNOWN';
  if (plan.queryPlan) {
    return findStage(plan.queryPlan);
  }
  if (plan.inputStage) {
    const child = findStage(plan.inputStage);
    const label = plan.stage || 'STAGE';
    return child && child !== 'UNKNOWN' ? `${label} -> ${child}` : label;
  }
  if (Array.isArray(plan.inputStages) && plan.inputStages.length > 0) {
    return `${plan.stage || 'STAGE'} -> ${findStage(plan.inputStages[0])}`;
  }
  if (plan.outerStage) {
    return `${plan.stage || 'STAGE'} -> ${findStage(plan.outerStage)}`;
  }
  return plan.stage || 'UNKNOWN';
}

function extractStats(exp) {
  if (exp && exp.executionStats) {
    const es = exp.executionStats;
    const plan = exp.queryPlanner && exp.queryPlanner.winningPlan;
    return {
      stage: findStage(plan),
      totalDocsExamined: es.totalDocsExamined ?? 0,
      nReturned: es.nReturned ?? 0,
      executionTimeMillis: es.executionTimeMillis ?? 0,
    };
  }
  if (exp && Array.isArray(exp.stages) && exp.stages.length > 0) {
    const first = exp.stages[0];
    if (first.$cursor) {
      return extractStats(first.$cursor);
    }
    const last = exp.stages[exp.stages.length - 1];
    return {
      stage: exp.stages.map((s) => Object.keys(s)[0]).join(' -> '),
      totalDocsExamined: first.totalDocsExamined ?? 0,
      nReturned: last.nReturned ?? 0,
      executionTimeMillis: last.executionTimeMillisMs ?? 0,
    };
  }
  return { stage: 'UNKNOWN', totalDocsExamined: -1, nReturned: -1, executionTimeMillis: -1 };
}

async function main() {
  const uri = process.env.MONGO_URI || config.mongoUri;
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const heavyUser = await db.collection('users').findOne({ phone: '9000000001' });
  const sampleStore = await db.collection('users').findOne({ role: 'vendor', isActive: true });
  const sampleProduct = await db.collection('products').findOne({ vendorId: sampleStore._id, status: 'active' });
  const sampleOrder = await db.collection('orders').findOne({});

  // Ensure at least 1 ledger entry exists so MongoDB explains the scan rather than returning EOF on an empty collection
  let tempLedgerId = null;
  let sampleLedger = await db.collection('ledgerentries').findOne({});
  if (!sampleLedger) {
    tempLedgerId = new mongoose.Types.ObjectId();
    await db.collection('ledgerentries').insertOne({
      _id: tempLedgerId,
      vendorId: sampleStore._id,
      orderId: sampleOrder._id,
      type: 'credit',
      amount: 100,
      note: 'explain-temp',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    sampleLedger = { orderId: sampleOrder._id };
  }

  try {
    const queries = [
      {
        name: 'nearby_stores',
        run: () =>
          mode === 'before'
            ? db.collection('users').find({ role: 'vendor' }).explain('executionStats')
            : db
                .collection('users')
                .find({ role: 'vendor', isActive: true })
                .project({ storeName: 1, storeAddress: 1, storeLat: 1, storeLng: 1, storeRadiusKm: 1, isOpen: 1, rating: 1 })
                .explain('executionStats'),
      },
      {
        name: 'categories_product_counts',
        run: () =>
          db.command({
            explain: {
              aggregate: 'products',
              pipeline: [{ $match: { status: 'active' } }, { $group: { _id: '$categoryId', count: { $sum: 1 } } }],
              cursor: {},
            },
            verbosity: 'executionStats',
          }),
      },
      {
        name: 'store_products',
        run: () => {
          const cursor = db
            .collection('products')
            .find({ vendorId: sampleStore._id, status: 'active', categoryId: sampleProduct.categoryId })
            .sort({ popularityScore: -1 });
          if (mode !== 'before') cursor.limit(20);
          return cursor.explain('executionStats');
        },
      },
      {
        name: 'order_history_heavy_user',
        run: () => {
          const cursor = db
            .collection('orders')
            .find({ userId: heavyUser._id })
            .sort({ createdAt: -1 });
          if (mode !== 'before') cursor.limit(10);
          return cursor.explain('executionStats');
        },
      },
      {
        name: 'ledger_by_order',
        run: () => db.collection('ledgerentries').find({ orderId: sampleLedger.orderId }).explain('executionStats'),
      },
    ];

    const rows = [];
    for (const q of queries) {
      const exp = await q.run();
      const s = extractStats(exp);
      rows.push({ query: q.name, ...s });
    }

    console.log(`\nMongoDB explain(${mode}) on db="${db.databaseName}"`);
    console.table(rows);
    console.log('EXPLAIN_JSON=' + JSON.stringify(rows));
  } finally {
    if (tempLedgerId) {
      await db.collection('ledgerentries').deleteOne({ _id: tempLedgerId });
    }
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
