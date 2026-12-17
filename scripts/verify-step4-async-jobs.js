/**
 * Verifies Step 4 (Background queue for slow/flaky post-order integrations).
 *   node scripts/verify-step4-async-jobs.js          -> in-process mock verification (fast, Redis-down & retry safe)
 *   node scripts/verify-step4-async-jobs.js --live   -> live HTTP + MongoDB/Redis test against running API
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function runMockTests() {
  const User = require('../src/models/user.model');
  const Product = require('../src/models/product.model');
  const Inventory = require('../src/models/inventory.model');
  const Order = require('../src/models/order.model');
  const OrderItem = require('../src/models/order-item.model');
  const OrderJob = require('../src/models/order-job.model');
  const Counter = require('../src/models/counter.model');
  const notificationClient = require('../src/integrations/notification.client');
  const invoiceClient = require('../src/integrations/invoice.client');
  const riderClient = require('../src/integrations/rider.client');
  const { OrderJobsQueue, orderJobsQueue } = require('../src/queues/order-jobs.queue');
  const ordersService = require('../src/modules/orders/orders.service');

  const storeId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const prodId = new mongoose.Types.ObjectId();

  const db = {
    order: null,
    jobs: [],
  };

  let sentPlaced = 0;
  let sentStore = 0;
  let invoiceCalls = 0;
  let riderCalls = 0;

  // Simulate slow + flaky external integrations (invoice fails on attempt 1)
  notificationClient.sendOrderPlaced = async () => {
    await new Promise((r) => setTimeout(r, 80));
    sentPlaced++;
  };
  notificationClient.sendStoreNewOrder = async () => {
    await new Promise((r) => setTimeout(r, 80));
    sentStore++;
  };
  invoiceClient.generateInvoice = async (o) => {
    await new Promise((r) => setTimeout(r, 80));
    invoiceCalls++;
    if (invoiceCalls === 1) {
      const err = new Error('invoice: upstream service unavailable');
      err.status = 502;
      throw err;
    }
    return { invoiceNumber: `INV-${o.orderNumber}` };
  };
  riderClient.assignRider = async () => {
    await new Promise((r) => setTimeout(r, 80));
    riderCalls++;
    return { riderName: 'Aman' };
  };

  mongoose.startSession = async () => ({
    withTransaction: async (fn) => fn(),
    endSession: async () => {},
  });

  User.findById = (id) => {
    const doc =
      String(id) === String(storeId)
        ? {
            _id: storeId,
            role: 'vendor',
            isActive: true,
            isOpen: true,
            storeName: 'Test Store',
            storeLat: LAT,
            storeLng: LNG,
            storeRadiusKm: 8,
          }
        : { _id: userId, phone: '9000000002' };
    return {
      select: () => ({ lean: async () => doc }),
      then: (res) => res(doc),
    };
  };
  Product.findById = async () => ({ _id: prodId, vendorId: storeId, status: 'active', name: 'Milk', price: 50 });
  Inventory.findOneAndUpdate = async () => ({ productId: prodId, stock: 9 });
  Counter.findOneAndUpdate = async () => ({ _id: 'orderNumber', seq: 100002 });
  Order.create = async (docs) => {
    db.order = { ...docs[0], _id: new mongoose.Types.ObjectId(), invoiceNumber: null, riderName: null, createdAt: new Date() };
    return [db.order];
  };
  Order.findById = async (id) => (db.order && String(id) === String(db.order._id) ? db.order : null);
  Order.updateOne = async (query, update) => {
    if (!db.order || String(query._id) !== String(db.order._id)) return;
    if (query.invoiceNumber === null && db.order.invoiceNumber !== null) return;
    if (query.riderName === null && db.order.riderName !== null) return;
    Object.assign(db.order, update.$set);
  };
  OrderItem.insertMany = async () => {};

  OrderJob.insertMany = async (docs) => {
    db.jobs = docs.map((d) => ({ ...d, _id: new mongoose.Types.ObjectId() }));
    return db.jobs;
  };
  OrderJob.findOneAndUpdate = async (query, update) => {
    const job = db.jobs.find((j) => String(j._id) === String(query._id));
    if (!job) return null;
    const now = new Date();
    const ok =
      (job.status === 'pending' && job.nextRunAt <= now) ||
      (job.status === 'processing' && job.lockedAt < new Date(now.getTime() - 30000));
    if (!ok) return null;
    Object.assign(job, update.$set);
    return { ...job };
  };
  OrderJob.updateOne = async (query, update) => {
    const job = db.jobs.find((j) => String(j._id) === String(query._id));
    if (job) Object.assign(job, update.$set);
  };
  OrderJob.find = (query) => {
    const now = new Date();
    const list = db.jobs.filter((j) => j.status === 'pending' && j.nextRunAt <= now);
    return {
      sort: () => ({
        limit: () => ({
          select: () => ({
            lean: async () => list,
          }),
        }),
      }),
    };
  };

  // Simulate Redis being completely DOWN
  const downRedis = {
    safeCommand: async () => null,
    close: async () => {},
  };
  orderJobsQueue.redis = downRedis;

  const t0 = performance.now();
  const summary = await ordersService.placeOrder(
    { _id: userId, phone: '9000000002' },
    {
      storeId: String(storeId),
      items: [{ productId: String(prodId), quantity: 1, price: 50 }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: 'Async Test', lat: LAT, lng: LNG },
    },
  );
  const placeMs = performance.now() - t0;

  assert.ok(placeMs < 150, `placeOrder took too long (${placeMs}ms); integrations must be async`);
  assert.ok(summary.id && summary.orderNumber);
  assert.equal(db.jobs.length, 4);

  // Start a worker with fast retry backoff and Redis down -> MongoDB fallback sweeps & retries
  const worker = new OrderJobsQueue({
    redis: downRedis,
    pollIntervalMs: 30,
    dbSweepIntervalMs: 30,
    baseBackoffMs: 50,
  });
  worker.start();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (db.jobs.every((j) => j.status === 'completed')) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  await worker.stop();

  assert.ok(db.jobs.every((j) => j.status === 'completed'), `Jobs did not all complete: ${JSON.stringify(db.jobs)}`);
  assert.equal(sentPlaced, 1, 'sendOrderPlaced must run exactly once');
  assert.equal(sentStore, 1, 'sendStoreNewOrder must run exactly once');
  assert.equal(riderCalls, 1, 'assignRider must run exactly once');
  assert.equal(invoiceCalls, 2, 'generateInvoice should retry once after 502 and succeed');
  assert.equal(db.order.invoiceNumber, `INV-${db.order.orderNumber}`);
  assert.equal(db.order.riderName, 'Aman');

  console.log(
    `Step 4 mock verification passed: placeOrder=${Math.round(placeMs)}ms (Redis down), ` +
      `failed invoice retried once, other jobs ran once, invoice=${db.order.invoiceNumber}, rider=${db.order.riderName}.`,
  );
}

async function runLiveTests() {
  const Order = require('../src/models/order.model');
  const OrderJob = require('../src/models/order-job.model');

  await mongoose.connect(config.mongoUri);

  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000002', password: 'password123' }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  const token = loginJson.data.token;

  const nearbyRes = await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`);
  const store = (await nearbyRes.json()).data.find((s) => s.isOpen);
  const prodRes = await fetch(`${BASE}/stores/${store.id}/products?limit=20`);
  const prod = (await prodRes.json()).data.items.find((p) => p.stock >= 10);
  assert.ok(prod, 'Need a product with stock >= 10 in test store');

  const times = [];
  const createdIds = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const res = await fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        storeId: store.id,
        items: [{ productId: prod.id, quantity: 1, price: prod.price }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: `Async Live ${i}`, lat: LAT, lng: LNG },
      }),
    });
    const elapsed = performance.now() - t0;
    times.push(elapsed);
    const body = await res.json();
    assert.equal(res.status, 201, `Request #${i} failed (${res.status}): ${JSON.stringify(body)}`);
    createdIds.push(body.data.id);
  }

  const avgMs = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  const maxMs = Math.round(Math.max(...times));
  assert.ok(avgMs < 250, `Expected avg POST /orders < 250ms, got ${avgMs}ms`);

  // Wait up to 20s for background jobs (including retries on 5-10% simulated 502s) to finish
  const deadline = Date.now() + 20000;
  let allDone = false;
  while (Date.now() < deadline) {
    const pending = await OrderJob.countDocuments({
      orderId: { $in: createdIds },
      status: { $ne: 'completed' },
    });
    if (pending === 0) {
      allDone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const orders = await Order.find({ _id: { $in: createdIds } }).lean();
  assert.ok(allDone, 'Not all OrderJobs completed within 20s');
  for (const o of orders) {
    assert.ok(o.invoiceNumber, `Order ${o._id} missing invoiceNumber`);
    assert.ok(o.riderName, `Order ${o._id} missing riderName`);
  }

  console.log('Step 4 LIVE verification passed:', {
    requests: 10,
    status201Count: createdIds.length,
    errorCount: 0,
    avgPlaceOrderMs: avgMs,
    maxPlaceOrderMs: maxMs,
    all40JobsCompleted: allDone,
  });
  await mongoose.disconnect();
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveTests() : runMockTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
