/**
 * Verifies Step 7 (GET /orders batching/pagination, unique orderNumber counter, POST /orders Idempotency-Key).
 *   node scripts/verify-step7-orders.js          -> in-process mock verification
 *   node scripts/verify-step7-orders.js --live   -> live HTTP + MongoDB verification
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function runMockTests() {
  const Order = require('../src/models/order.model');
  const OrderItem = require('../src/models/order-item.model');
  const User = require('../src/models/user.model');
  const Product = require('../src/models/product.model');
  const Inventory = require('../src/models/inventory.model');
  const OrderJob = require('../src/models/order-job.model');
  const Counter = require('../src/models/counter.model');
  const { orderJobsQueue } = require('../src/queues/order-jobs.queue');
  const { redisClient } = require('../src/config/redis');
  const ordersService = require('../src/modules/orders/orders.service');

  // Verify Order indexes in schema
  const idxSpecs = Order.schema.indexes().map(([spec]) => JSON.stringify(spec));
  assert.ok(idxSpecs.includes(JSON.stringify({ userId: 1, createdAt: -1 })), 'Missing { userId: 1, createdAt: -1 } index');
  assert.ok(idxSpecs.includes(JSON.stringify({ userId: 1, idempotencyKey: 1 })), 'Missing idempotencyKey index');
  assert.equal(Order.schema.path('orderNumber').options.unique, true, 'orderNumber must be unique');

  const userId = new mongoose.Types.ObjectId();
  const storeId = new mongoose.Types.ObjectId();
  const prodId = new mongoose.Types.ObjectId();

  const ordersDb = [];
  let seq = 250000;
  let stock = 20;
  let orderItemFindCalls = 0;
  let userFindByIdCalls = 0;

  orderJobsQueue.enqueue = async () => {};
  redisClient.safeCommand = async () => null;
  mongoose.startSession = async () => ({
    withTransaction: async (fn) => fn(),
    endSession: async () => {},
  });

  Counter.findOneAndUpdate = async () => ({ _id: 'orderNumber', seq: ++seq });
  User.findById = (id) => {
    userFindByIdCalls++;
    const doc = {
      _id: storeId,
      role: 'vendor',
      isActive: true,
      isOpen: true,
      storeName: 'Fast Mart',
      storeLat: LAT,
      storeLng: LNG,
      storeRadiusKm: 8,
    };
    return {
      select: () => ({ lean: async () => doc }),
      then: (r) => r(doc),
    };
  };
  User.find = () => ({
    select: () => ({
      lean: async () => [{ _id: storeId, storeName: 'Fast Mart' }],
    }),
  });
  Product.findById = async () => ({ _id: prodId, vendorId: storeId, status: 'active', name: 'Milk', price: 50 });
  Inventory.findOneAndUpdate = async (_q, u) => {
    stock += u.$inc.stock;
    return { productId: prodId, stock };
  };
  Order.findOne = (q) => ({
    lean: async () =>
      ordersDb.find(
        (o) => String(o.userId) === String(q.userId) && o.idempotencyKey === q.idempotencyKey,
      ) || null,
  });
  Order.create = async (docs) => {
    const doc = { ...docs[0], _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
    ordersDb.push(doc);
    return [doc];
  };
  OrderItem.insertMany = async () => {};
  OrderJob.insertMany = async (docs) => docs.map((d) => ({ ...d, _id: new mongoose.Types.ObjectId() }));

  // 1. Concurrent placeOrder calls -> unique orderNumbers
  const placed = await Promise.all(
    Array.from({ length: 10 }, () =>
      ordersService.placeOrder(
        { _id: userId },
        {
          storeId: String(storeId),
          items: [{ productId: String(prodId), quantity: 1, price: 50 }],
          paymentMethod: 'cod',
          deliveryAddress: { line1: '1st Cross', lat: LAT, lng: LNG },
        },
      ),
    ),
  );
  const nums = new Set(placed.map((o) => o.orderNumber));
  assert.equal(nums.size, 10, 'Every concurrent order must get a unique orderNumber');

  // 2. Idempotency-Key retry returns same order without decrementing stock twice
  const stockBeforeIdem = stock;
  const first = await ordersService.placeOrder(
    { _id: userId },
    {
      storeId: String(storeId),
      items: [{ productId: String(prodId), quantity: 1, price: 50 }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: '1st Cross', lat: LAT, lng: LNG },
    },
    'idem-key-123',
  );
  const replay = await ordersService.placeOrder(
    { _id: userId },
    {
      storeId: String(storeId),
      items: [{ productId: String(prodId), quantity: 1, price: 50 }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: '1st Cross', lat: LAT, lng: LNG },
    },
    'idem-key-123',
  );
  assert.equal(replay.id, first.id);
  assert.equal(replay.orderNumber, first.orderNumber);
  assert.equal(replay._replayed, true);
  assert.equal(stock, stockBeforeIdem - 1, 'Stock must only decrement once for replayed Idempotency-Key');

  // 3. listMyOrders uses DB pagination + batched queries (0 N+1 loops)
  let skipPassed = null;
  let limitPassed = null;
  Order.find = () => {
    const chain = {
      sort: () => chain,
      skip: (n) => { skipPassed = n; return chain; },
      limit: (n) => { limitPassed = n; return chain; },
      lean: async () => ordersDb.slice(0, 5),
    };
    return chain;
  };
  Order.countDocuments = async () => ordersDb.length;
  OrderItem.find = () => {
    orderItemFindCalls++;
    return {
      select: () => ({
        lean: async () => ordersDb.slice(0, 5).map((o) => ({ orderId: o._id, name: 'Milk', quantity: 2 })),
      }),
    };
  };
  userFindByIdCalls = 0;

  const history = await ordersService.listMyOrders({ _id: userId }, { page: 2, limit: 5 });
  assert.equal(skipPassed, 5);
  assert.equal(limitPassed, 5);
  assert.equal(history.total, ordersDb.length);
  assert.equal(orderItemFindCalls, 1, 'listMyOrders must batch OrderItem.find into 1 call');
  assert.equal(userFindByIdCalls, 0, 'listMyOrders must not call User.findById in a loop');

  console.log('Step 7 mock verification passed: unique orderNumbers, Idempotency-Key replay, batched listMyOrders.');
}

async function runLiveTests() {
  const Order = require('../src/models/order.model');
  await mongoose.connect(config.mongoUri);

  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000002', password: 'password123' }),
  });
  const token = (await loginRes.json()).data.token;

  const nearbyRes = await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`);
  const store = (await nearbyRes.json()).data.find((s) => s.isOpen);
  const prodRes = await fetch(`${BASE}/stores/${store.id}/products?limit=20`);
  const prod = (await prodRes.json()).data.items.find((p) => p.stock >= 10);

  // 1. 10 concurrent orders -> 10 unique orderNumbers
  const concurrent = await Promise.all(
    Array.from({ length: 10 }, () =>
      fetch(`${BASE}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          storeId: store.id,
          items: [{ productId: prod.id, quantity: 1, price: prod.price }],
          paymentMethod: 'cod',
          deliveryAddress: { line1: 'Concurrent OrderNumber', lat: LAT, lng: LNG },
        }),
      }).then(async (r) => ({ status: r.status, body: await r.json() })),
    ),
  );
  for (const r of concurrent) assert.equal(r.status, 201, JSON.stringify(r.body));
  const orderNums = new Set(concurrent.map((r) => r.body.data.orderNumber));
  assert.equal(orderNums.size, 10, 'Concurrent orders produced duplicate orderNumbers');

  // 2. Idempotency-Key retry (both concurrent & sequential)
  const key = `idem-live-${Date.now()}`;
  const [r1, r2] = await Promise.all([
    fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'Idempotency-Key': key,
      },
      body: JSON.stringify({
        storeId: store.id,
        items: [{ productId: prod.id, quantity: 1, price: prod.price }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Idempotency Live', lat: LAT, lng: LNG },
      }),
    }).then(async (r) => ({ status: r.status, body: await r.json() })),
    fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'Idempotency-Key': key,
      },
      body: JSON.stringify({
        storeId: store.id,
        items: [{ productId: prod.id, quantity: 1, price: prod.price }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Idempotency Live', lat: LAT, lng: LNG },
      }),
    }).then(async (r) => ({ status: r.status, body: await r.json() })),
  ]);

  assert.ok([200, 201].includes(r1.status) && [200, 201].includes(r2.status));
  assert.equal(r1.body.data.id, r2.body.data.id, 'Concurrent Idempotency-Key must return same order ID');

  const r3Res = await fetch(`${BASE}/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      storeId: store.id,
      items: [{ productId: prod.id, quantity: 1, price: prod.price }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: 'Idempotency Live', lat: LAT, lng: LNG },
    }),
  });
  const r3Body = await r3Res.json();
  assert.equal(r3Res.status, 200);
  assert.equal(r3Body.data.id, r1.body.data.id);

  const countForKey = await Order.countDocuments({ idempotencyKey: key });
  assert.equal(countForKey, 1, 'Expected exactly 1 Order document for Idempotency-Key');

  console.log('Step 7 LIVE verification passed:', {
    uniqueOrderNumbers: orderNums.size,
    idempotentOrderId: r1.body.data.id,
    replayStatus: r3Res.status,
    ordersCreatedForKey: countForKey,
  });
  await mongoose.disconnect();
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveTests() : runMockTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
