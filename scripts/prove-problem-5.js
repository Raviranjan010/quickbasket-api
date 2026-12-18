/**
 * Phase 2 - Problem 5 Proof:
 * Fires 25 parallel POST /orders against stock=5 -> stock never < 0 and exactly 5 succeed.
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');
const User = require('../src/models/user.model');
const Inventory = require('../src/models/inventory.model');
const Order = require('../src/models/order.model');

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
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=20`)).json()).data.items[0];
  const invOrig = await Inventory.findOne({ productId: prod.id });

  try {
    const initialStock = 5;
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: initialStock } });

    const beforeTs = new Date();
    const responses = await Promise.all(
      Array.from({ length: 25 }, () =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            storeId: store.id,
            items: [{ productId: prod.id, quantity: 1, price: prod.price }],
            paymentMethod: 'cod',
            deliveryAddress: { line1: 'Problem 5 Stock Race', lat: LAT, lng: LNG },
          }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ),
    );

    const okCount = responses.filter((r) => r.status === 201).length;
    const failCount = responses.filter((r) => r.status === 400).length;
    const invAfter = await Inventory.findOne({ productId: prod.id });
    const ordersCreated = await Order.countDocuments({ userId, createdAt: { $gte: beforeTs } });

    assert.equal(okCount, initialStock, `Expected ${initialStock} HTTP 201, got ${okCount}`);
    assert.equal(failCount, 20, `Expected 20 HTTP 400, got ${failCount}`);
    assert.equal(invAfter.stock, 0, `Stock must be 0 and never negative, got ${invAfter.stock}`);
    assert.equal(ordersCreated, initialStock);

    console.log('PASS: Problem 5', {
      parallelRequests: 25,
      initialStock,
      succeeded201: okCount,
      rejected400: failCount,
      finalStock: invAfter.stock,
    });
  } finally {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: invOrig.stock } });
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('FAIL: Problem 5', err);
  process.exit(1);
});
