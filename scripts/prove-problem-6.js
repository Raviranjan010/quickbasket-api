/**
 * Phase 2 - Problem 6 Proof:
 * Fires 20 parallel wallet orders -> walletBalance == initial - sum(debits) + sum(credits) and never < 0.
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');
const { haversineKm, deliveryFeeForKm } = require('../src/utils/geo');
const User = require('../src/models/user.model');
const Inventory = require('../src/models/inventory.model');
const WalletTransaction = require('../src/models/wallet-transaction.model');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function main() {
  await mongoose.connect(config.mongoUri);

  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000003', password: 'password123' }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  const token = loginJson.data.token;
  const userId = loginJson.data.user.id;

  const store = (await (await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`)).json()).data.find((s) => s.isOpen);
  const storeDoc = await User.findById(store.id);
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=20`)).json()).data.items[0];

  const invOrig = await Inventory.findOne({ productId: prod.id });
  const userOrig = await User.findById(userId);
  const orderCost = prod.price + deliveryFeeForKm(haversineKm(LAT, LNG, storeDoc.storeLat, storeDoc.storeLng));

  try {
    const maxAffordable = 5;
    const initialBalance = orderCost * maxAffordable;
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: 30 } });
    await User.updateOne({ _id: userId }, { $set: { walletBalance: initialBalance } });

    const beforeTs = new Date();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            storeId: store.id,
            items: [{ productId: prod.id, quantity: 1, price: prod.price }],
            paymentMethod: 'wallet',
            deliveryAddress: { line1: 'Problem 6 Wallet Race', lat: LAT, lng: LNG },
          }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ),
    );

    const okCount = responses.filter((r) => r.status === 201).length;
    const failCount = responses.filter((r) => r.status === 400).length;
    const userAfter = await User.findById(userId);
    const txs = await WalletTransaction.find({ userId, createdAt: { $gte: beforeTs } }).lean();

    const sumDebits = txs.filter((t) => t.type === 'debit').reduce((s, t) => s + t.amount, 0);
    const sumCredits = txs.filter((t) => t.type === 'credit').reduce((s, t) => s + t.amount, 0);
    const expectedBalance = initialBalance - sumDebits + sumCredits;

    assert.equal(okCount, maxAffordable);
    assert.equal(failCount, 15);
    assert.ok(userAfter.walletBalance >= 0, `Wallet went negative: ${userAfter.walletBalance}`);
    assert.equal(userAfter.walletBalance, expectedBalance, 'Wallet balance must equal initial - debits + credits');

    console.log('PASS: Problem 6', {
      parallelRequests: 20,
      initialBalance,
      succeeded201: okCount,
      rejected400: failCount,
      walletTxCount: txs.length,
      sumDebits,
      sumCredits,
      finalBalance: userAfter.walletBalance,
    });
  } finally {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: invOrig.stock } });
    await User.updateOne({ _id: userId }, { $set: { walletBalance: userOrig.walletBalance } });
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('FAIL: Problem 6', err);
  process.exit(1);
});
