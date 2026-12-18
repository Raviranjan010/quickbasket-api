/**
 * Phase 2 - Problem 3 Proof:
 * 1) Same Idempotency-Key sent concurrently (10x) -> 1 Order, 1 WalletTransaction, 1 wallet debit.
 * 2) Reusing same Idempotency-Key with a different payload -> 409 Conflict.
 * 3) Failing third-party integration -> order still returns 201 quickly, failed job retries, succeeded jobs never run twice.
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');
const { haversineKm, deliveryFeeForKm } = require('../src/utils/geo');
const User = require('../src/models/user.model');
const Inventory = require('../src/models/inventory.model');
const Order = require('../src/models/order.model');
const OrderJob = require('../src/models/order-job.model');
const WalletTransaction = require('../src/models/wallet-transaction.model');
const invoiceClient = require('../src/integrations/invoice.client');
const notificationClient = require('../src/integrations/notification.client');
const riderClient = require('../src/integrations/rider.client');
const { OrderJobsQueue } = require('../src/queues/order-jobs.queue');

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
  assert.equal(loginRes.status, 200, `Login failed: ${JSON.stringify(loginJson)}`);
  const token = loginJson.data.token;
  const userId = loginJson.data.user.id;

  const store = (await (await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`)).json()).data.find((s) => s.isOpen);
  const storeDoc = await User.findById(store.id);
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=20`)).json()).data.items[0];

  const invOrig = await Inventory.findOne({ productId: prod.id });
  const userOrig = await User.findById(userId);
  const distanceKm = haversineKm(LAT, LNG, storeDoc.storeLat, storeDoc.storeLng);
  const orderCost = prod.price + deliveryFeeForKm(distanceKm);

  try {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: 30 } });
    await User.updateOne({ _id: userId }, { $set: { walletBalance: orderCost * 2 } });

    // Part A: 10 concurrent POST /orders with the SAME Idempotency-Key (wallet)
    const idemKey = `proof-p3-${Date.now()}`;
    const payload = {
      storeId: store.id,
      items: [{ productId: prod.id, quantity: 1, price: prod.price }],
      paymentMethod: 'wallet',
      deliveryAddress: { line1: 'Problem 3 Proof', lat: LAT, lng: LNG },
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'Idempotency-Key': idemKey,
          },
          body: JSON.stringify(payload),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ),
    );

    for (const r of responses) {
      assert.ok([200, 201].includes(r.status), `Unexpected status ${r.status}: ${JSON.stringify(r.body)}`);
    }
    const orderIds = new Set(responses.map((r) => r.body.data.id));
    assert.equal(orderIds.size, 1, 'Expected 1 unique order ID for concurrent Idempotency-Key');

    const [createdOrderId] = orderIds;
    const orderCount = await Order.countDocuments({ userId, idempotencyKey: idemKey });
    const txCount = await WalletTransaction.countDocuments({ orderId: createdOrderId, reason: 'order_payment' });
    const userAfter = await User.findById(userId);
    const invAfter = await Inventory.findOne({ productId: prod.id });

    assert.equal(orderCount, 1, 'Expected exactly 1 Order in DB');
    assert.equal(txCount, 1, 'Expected exactly 1 WalletTransaction debit in DB');
    assert.equal(userAfter.walletBalance, orderCost, 'Expected wallet debited exactly once');
    assert.equal(invAfter.stock, 29, 'Expected stock decremented exactly once');

    // Part B: Same Idempotency-Key with DIFFERENT payload -> 409 Conflict
    const mismatchRes = await fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ ...payload, items: [{ productId: prod.id, quantity: 2, price: prod.price }] }),
    });
    assert.equal(mismatchRes.status, 409, `Expected 409 on payload mismatch, got ${mismatchRes.status}`);

    // Part C: Live burst of 12 COD orders (probabilistically hits 502s in simulate.js) -> 0 HTTP errors, all 48 jobs complete
    const codIds = [];
    const times = [];
    for (let i = 0; i < 12; i++) {
      const t0 = performance.now();
      const res = await fetch(`${BASE}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...payload, paymentMethod: 'cod' }),
      });
      times.push(performance.now() - t0);
      assert.equal(res.status, 201, `COD order #${i} failed with ${res.status}`);
      codIds.push((await res.json()).data.id);
    }
    const avgMs = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
    assert.ok(avgMs < 250, `Expected async POST /orders < 250ms avg, got ${avgMs}ms`);

    const deadline = Date.now() + 25000;
    let remaining = 1;
    while (Date.now() < deadline) {
      remaining = await OrderJob.countDocuments({ orderId: { $in: codIds }, status: { $ne: 'completed' } });
      if (remaining === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(remaining, 0, `Expected all 48 OrderJobs completed, remaining=${remaining}`);

    // Part D: Deterministic retry + idempotency check (isolated in-memory stubs so Terminal 1 worker cannot steal the job)
    const origInvFn = invoiceClient.generateInvoice;
    const origPlacedFn = notificationClient.sendOrderPlaced;
    const origStoreFn = notificationClient.sendStoreNewOrder;
    const origRiderFn = riderClient.assignRider;
    const origOrderFindById = Order.findById;
    const origOrderUpdateOne = Order.updateOne;
    const origJobFindOneAndUpdate = OrderJob.findOneAndUpdate;
    const origJobUpdateOne = OrderJob.updateOne;
    const origJobFind = OrderJob.find;

    let invAttempts = 0;
    let placedRuns = 0;
    const testOrderId = new mongoose.Types.ObjectId();
    const fakeOrder = {
      _id: testOrderId,
      orderNumber: `QB_P3_${Date.now()}`,
      userId,
      vendorId: store.id,
      invoiceNumber: null,
      riderName: null,
    };
    const fakeJobs = ['send_order_placed', 'send_store_new_order', 'generate_invoice', 'assign_rider'].map((type) => ({
      _id: new mongoose.Types.ObjectId(),
      orderId: testOrderId,
      type,
      status: 'pending',
      attempts: 0,
      maxAttempts: 5,
      nextRunAt: new Date(),
      lockedAt: null,
    }));

    try {
      Order.findById = async () => fakeOrder;
      Order.updateOne = async (q, u) => {
        if (q.invoiceNumber === null && fakeOrder.invoiceNumber !== null) return;
        if (q.riderName === null && fakeOrder.riderName !== null) return;
        Object.assign(fakeOrder, u.$set);
      };
      OrderJob.findOneAndUpdate = async (q, u) => {
        const j = fakeJobs.find((x) => String(x._id) === String(q._id));
        const now = new Date();
        if (!j || j.status !== 'pending' || j.nextRunAt > now) return null;
        Object.assign(j, u.$set);
        return { ...j };
      };
      OrderJob.updateOne = async (q, u) => {
        const j = fakeJobs.find((x) => String(x._id) === String(q._id));
        if (j) Object.assign(j, u.$set);
      };
      OrderJob.find = () => ({
        sort: () => ({
          limit: () => ({
            select: () => ({
              lean: async () => fakeJobs.filter((j) => j.status === 'pending' && j.nextRunAt <= new Date()),
            }),
          }),
        }),
      });

      notificationClient.sendOrderPlaced = async () => { placedRuns++; };
      notificationClient.sendStoreNewOrder = async () => {};
      riderClient.assignRider = async () => ({ riderName: 'Ravi' });
      invoiceClient.generateInvoice = async (o) => {
        invAttempts++;
        if (invAttempts === 1) {
          const e = new Error('simulated 502');
          e.status = 502;
          throw e;
        }
        return { invoiceNumber: `INV-${o.orderNumber}` };
      };

      const q = new OrderJobsQueue({
        redis: { safeCommand: async () => null, close: async () => {} },
        pollIntervalMs: 30,
        dbSweepIntervalMs: 30,
        baseBackoffMs: 50,
      });
      q.start();
      const d2 = Date.now() + 4000;
      while (Date.now() < d2) {
        if (fakeJobs.every((j) => j.status === 'completed')) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      await q.stop();

      assert.equal(invAttempts, 2, 'Failed invoice job must retry once and succeed');
      assert.equal(placedRuns, 1, 'Succeeded notification job must NOT run twice');
      assert.ok(fakeOrder.invoiceNumber && fakeOrder.riderName);
    } finally {
      invoiceClient.generateInvoice = origInvFn;
      notificationClient.sendOrderPlaced = origPlacedFn;
      notificationClient.sendStoreNewOrder = origStoreFn;
      riderClient.assignRider = origRiderFn;
      Order.findById = origOrderFindById;
      Order.updateOne = origOrderUpdateOne;
      OrderJob.findOneAndUpdate = origJobFindOneAndUpdate;
      OrderJob.updateOne = origJobUpdateOne;
      OrderJob.find = origJobFind;
    }

    console.log('PASS: Problem 3', {
      concurrentIdempotencyRequests: 10,
      ordersCreated: orderCount,
      walletDebits: txCount,
      mismatchStatus: mismatchRes.status,
      asyncCodRequests: 12,
      avgPostOrderMs: avgMs,
      deterministicRetryAttempts: invAttempts,
      succeededNotificationRuns: placedRuns,
    });
  } finally {
    await Inventory.updateOne({ productId: prod.id }, { $set: { stock: invOrig.stock } });
    await User.updateOne({ _id: userId }, { $set: { walletBalance: userOrig.walletBalance } });
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('FAIL: Problem 3', err);
  process.exit(1);
});
