/**
 * Phase 2 - Problem 8 Proof:
 * Fires 100 parallel POST /orders -> 100 HTTP 201s with 100 distinct orderNumbers.
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');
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
    body: JSON.stringify({ phone: '9000000002', password: 'password123' }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  const token = loginJson.data.token;

  const store = (await (await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`)).json()).data.find((s) => s.isOpen);
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=20`)).json()).data.items[0];
  const invOrig = await Inventory.findOne({ productId: prod.id });

  try {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: 120 } });

    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, idx) =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            storeId: store.id,
            items: [{ productId: prod.id, quantity: 1, price: prod.price }],
            paymentMethod: 'cod',
            deliveryAddress: { line1: `Problem 8 #${idx}`, lat: LAT, lng: LNG },
          }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ),
    );

    const ok = responses.filter((r) => r.status === 201);
    assert.equal(ok.length, 100, `Expected 100 HTTP 201s, got ${ok.length}`);

    const orderNumbers = new Set(ok.map((r) => r.body.data.orderNumber));
    assert.equal(orderNumbers.size, 100, `Expected 100 unique orderNumbers, got ${orderNumbers.size}`);

    const dbCount = await Order.countDocuments({ _id: { $in: ok.map((r) => r.body.data.id) } });
    assert.equal(dbCount, 100);

    console.log('PASS: Problem 8', {
      parallelOrders: 100,
      uniqueOrderNumbers: orderNumbers.size,
      dbCount,
      sampleRange: [ok[0].body.data.orderNumber, ok[ok.length - 1].body.data.orderNumber],
    });
  } finally {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: invOrig.stock } });
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('FAIL: Problem 8', err);
  process.exit(1);
});
