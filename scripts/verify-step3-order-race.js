/**
 * Verifies Step 3 (Atomic inventory & wallet concurrency in placeOrder).
 *   node scripts/verify-step3-order-race.js          -> in-process mock concurrency & rollback tests
 *   node scripts/verify-step3-order-race.js --live   -> 25+ concurrent HTTP POST /orders against running API + MongoDB
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../src/config');
const { haversineKm, deliveryFeeForKm } = require('../src/utils/geo');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function runMockTests() {
  const User = require('../src/models/user.model');
  const Product = require('../src/models/product.model');
  const Inventory = require('../src/models/inventory.model');
  const Order = require('../src/models/order.model');
  const OrderItem = require('../src/models/order-item.model');
  const WalletTransaction = require('../src/models/wallet-transaction.model');
  const notificationClient = require('../src/integrations/notification.client');
  const invoiceClient = require('../src/integrations/invoice.client');
  const riderClient = require('../src/integrations/rider.client');
  const ordersService = require('../src/modules/orders/orders.service');

  const storeId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const prodA = new mongoose.Types.ObjectId();
  const prodB = new mongoose.Types.ObjectId();

  // Stub external integrations so mock test stays deterministic and fast
  notificationClient.sendOrderPlaced = async () => {};
  notificationClient.sendStoreNewOrder = async () => {};
  invoiceClient.generateInvoice = async (o) => ({ invoiceNumber: `INV-${o.orderNumber}` });
  riderClient.assignRider = async () => ({ riderName: 'Aman' });

  const state = {
    inv: { [String(prodA)]: 5, [String(prodB)]: 0 },
    walletBalance: 150,
    orders: [],
    orderItems: [],
    walletTxs: [],
    orderSeq: 0,
  };

  // Transactional snapshot/rollback simulator for mock mode
  let txLock = Promise.resolve();
  mongoose.startSession = async () => ({
    withTransaction: async (fn) => {
      const prev = txLock;
      let release;
      txLock = new Promise((r) => (release = r));
      await prev;
      const snap = JSON.parse(JSON.stringify(state));
      try {
        await fn();
      } catch (err) {
        Object.assign(state, snap);
        throw err;
      } finally {
        release();
      }
    },
    endSession: async () => {},
  });

  User.findById = async (id) =>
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
      : null;

  Product.findById = async (id) => {
    if (String(id) === String(prodA)) {
      return { _id: prodA, vendorId: storeId, status: 'active', name: 'Milk', price: 50 };
    }
    if (String(id) === String(prodB)) {
      return { _id: prodB, vendorId: storeId, status: 'active', name: 'Bread', price: 40 };
    }
    return null;
  };

  Inventory.findOneAndUpdate = async (query, update) => {
    const pid = String(query.productId);
    const minStock = query.stock?.$gte ?? 0;
    if ((state.inv[pid] ?? 0) < minStock) return null;
    state.inv[pid] += update.$inc.stock;
    return { productId: query.productId, stock: state.inv[pid] };
  };

  User.findOneAndUpdate = async (query, update) => {
    const minBal = query.walletBalance?.$gte ?? 0;
    if (state.walletBalance < minBal) return null;
    state.walletBalance += update.$inc.walletBalance;
    return { _id: userId, walletBalance: state.walletBalance };
  };

  Order.countDocuments = async () => state.orderSeq;
  Order.create = async (docs) => {
    return docs.map((d) => {
      state.orderSeq++;
      const doc = { ...d, _id: new mongoose.Types.ObjectId(), createdAt: new Date(), save: async () => {} };
      state.orders.push(doc);
      return doc;
    });
  };
  OrderItem.insertMany = async (docs) => {
    state.orderItems.push(...docs);
  };
  WalletTransaction.create = async (docs) => {
    state.walletTxs.push(...docs);
  };

  // Test 1: 25 concurrent wallet orders where stock=5 and walletBalance=150 (3 orders max)
  const customer = { _id: userId, phone: '9000000002' };
  const walletBurst = await Promise.allSettled(
    Array.from({ length: 25 }, () =>
      ordersService.placeOrder(customer, {
        storeId: String(storeId),
        items: [{ productId: String(prodA), quantity: 1, price: 50 }],
        paymentMethod: 'wallet',
        deliveryAddress: { line1: 'Test St', lat: LAT, lng: LNG },
      }),
    ),
  );
  const walletOk = walletBurst.filter((r) => r.status === 'fulfilled').length;
  assert.equal(walletOk, 3, 'Exactly 3 orders should succeed with walletBalance=150');
  assert.equal(state.walletBalance, 0, 'Wallet balance must never go negative');
  assert.equal(state.inv[String(prodA)], 2, 'Stock should be 5 - 3 = 2');
  assert.equal(state.walletTxs.length, 3, 'Exactly 3 wallet debit transactions');

  // Test 2: Rollback check when item 1 has stock (2) and item 2 has stock (0)
  await assert.rejects(
    () =>
      ordersService.placeOrder(customer, {
        storeId: String(storeId),
        items: [
          { productId: String(prodA), quantity: 1, price: 50 },
          { productId: String(prodB), quantity: 1, price: 40 },
        ],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Test St', lat: LAT, lng: LNG },
      }),
    (e) => e.status === 400 && /Bread is out of stock/.test(e.message),
  );
  assert.equal(state.inv[String(prodA)], 2, 'Item 1 stock must roll back to 2 when item 2 fails');

  // Test 3: Duplicate productId lines in one request exceeding stock (qty 2 + qty 2 > stock 2)
  await assert.rejects(
    () =>
      ordersService.placeOrder(customer, {
        storeId: String(storeId),
        items: [
          { productId: String(prodA), quantity: 2, price: 50 },
          { productId: String(prodA), quantity: 2, price: 50 },
        ],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Test St', lat: LAT, lng: LNG },
      }),
    (e) => e.status === 400,
  );
  assert.equal(state.inv[String(prodA)], 2, 'Duplicate lines must be summed and rejected');

  // Test 4: 25 concurrent COD orders for remaining stock=2
  const codBurst = await Promise.allSettled(
    Array.from({ length: 25 }, () =>
      ordersService.placeOrder(customer, {
        storeId: String(storeId),
        items: [{ productId: String(prodA), quantity: 1, price: 50 }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Test St', lat: LAT, lng: LNG },
      }),
    ),
  );
  const codOk = codBurst.filter((r) => r.status === 'fulfilled').length;
  assert.equal(codOk, 2, 'Exactly 2 COD orders should succeed with stock=2');
  assert.equal(state.inv[String(prodA)], 0, 'Stock must stop at 0 and never go negative');

  console.log('Step 3 mock verification passed: stock never negative, wallet never negative, rollbacks clean.');
}

async function runLiveTests() {
  const User = require('../src/models/user.model');
  const Inventory = require('../src/models/inventory.model');
  const Order = require('../src/models/order.model');
  const WalletTransaction = require('../src/models/wallet-transaction.model');

  await mongoose.connect(config.mongoUri);

  // Use customer 9000000003 for isolated concurrency testing, then restore balance
  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000003', password: 'password123' }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  const token = loginJson.data.token;
  const userId = loginJson.data.user.id;

  const nearbyRes = await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`);
  const store = (await nearbyRes.json()).data.find((s) => s.isOpen);
  const storeDoc = await User.findById(store.id);

  const prodRes = await fetch(`${BASE}/stores/${store.id}/products?limit=20`);
  const prods = (await prodRes.json()).data.items;
  assert.ok(prods.length >= 2, 'Need at least 2 products in test store');
  const prodA = prods[0];
  const prodB = prods[1];

  const invAOrig = await Inventory.findOne({ productId: prodA.id });
  const invBOrig = await Inventory.findOne({ productId: prodB.id });
  const userOrig = await User.findById(userId);

  const distanceKm = haversineKm(LAT, LNG, storeDoc.storeLat, storeDoc.storeLng);
  const deliveryFee = deliveryFeeForKm(distanceKm);
  const orderCost = prodA.price + deliveryFee;

  try {
    // Phase A: 25 concurrent wallet orders: stock=5, walletBalance = 3 * orderCost
    await Inventory.updateOne({ productId: prodA.id }, { $set: { stock: 5 } });
    const initialWallet = orderCost * 3;
    await User.updateOne({ _id: userId }, { $set: { walletBalance: initialWallet } });

    const beforeTestTs = new Date();
    const walletResponses = await Promise.all(
      Array.from({ length: 25 }, () =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            storeId: store.id,
            items: [{ productId: prodA.id, quantity: 1, price: prodA.price }],
            paymentMethod: 'wallet',
            deliveryAddress: { line1: 'Race Test', lat: LAT, lng: LNG },
          }),
        }),
      ),
    );

    const invAfterA = await Inventory.findOne({ productId: prodA.id });
    const userAfterA = await User.findById(userId);
    const createdOrdersA = await Order.find({ userId, createdAt: { $gte: beforeTestTs } });
    const debitTxsA = await WalletTransaction.find({
      userId,
      reason: 'order_payment',
      createdAt: { $gte: beforeTestTs },
    });

    assert.ok(invAfterA.stock >= 0, `Stock went negative: ${invAfterA.stock}`);
    assert.ok(userAfterA.walletBalance >= 0, `Wallet went negative: ${userAfterA.walletBalance}`);
    assert.equal(createdOrdersA.length, 3, `Expected 3 orders committed, got ${createdOrdersA.length}`);
    assert.equal(invAfterA.stock, 2, `Expected remaining stock 2, got ${invAfterA.stock}`);
    assert.equal(userAfterA.walletBalance, 0, `Expected wallet 0, got ${userAfterA.walletBalance}`);
    assert.equal(debitTxsA.length, 3, 'Expected 3 wallet debit records');

    // Phase B: 25 concurrent COD orders for remaining stock=2 (can't exceed 2)
    const beforeCodTs = new Date();
    await Promise.all(
      Array.from({ length: 25 }, () =>
        fetch(`${BASE}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            storeId: store.id,
            items: [{ productId: prodA.id, quantity: 1, price: prodA.price }],
            paymentMethod: 'cod',
            deliveryAddress: { line1: 'Race Test COD', lat: LAT, lng: LNG },
          }),
        }),
      ),
    );
    const invAfterB = await Inventory.findOne({ productId: prodA.id });
    const createdOrdersB = await Order.find({ userId, paymentMethod: 'cod', createdAt: { $gte: beforeCodTs } });
    assert.equal(invAfterB.stock, 0, `Expected stock 0, got ${invAfterB.stock}`);
    assert.equal(createdOrdersB.length, 2, `Expected 2 COD orders committed, got ${createdOrdersB.length}`);

    // Phase C: Rollback check on multi-item partial failure (prodA stock=4, prodB stock=0)
    await Inventory.updateOne({ productId: prodA.id }, { $set: { stock: 4 } });
    await Inventory.updateOne({ productId: prodB.id }, { $set: { stock: 0 } });
    const failRes = await fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        storeId: store.id,
        items: [
          { productId: prodA.id, quantity: 2, price: prodA.price },
          { productId: prodB.id, quantity: 1, price: prodB.price },
        ],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Rollback Test', lat: LAT, lng: LNG },
      }),
    });
    assert.equal(failRes.status, 400);
    const invAfterC = await Inventory.findOne({ productId: prodA.id });
    assert.equal(invAfterC.stock, 4, 'prodA stock must roll back to 4 when prodB is out of stock');

    console.log('Step 3 LIVE race & rollback verification passed:', {
      walletBurstRequests: walletResponses.length,
      walletOrdersCommitted: createdOrdersA.length,
      finalWalletBalance: userAfterA.walletBalance,
      codOrdersCommitted: createdOrdersB.length,
      finalStockAfterCod: invAfterB.stock,
      rollbackStockPreserved: invAfterC.stock,
    });
  } finally {
    await Inventory.updateOne({ productId: prodA.id }, { $set: { stock: invAOrig.stock } });
    await Inventory.updateOne({ productId: prodB.id }, { $set: { stock: invBOrig.stock } });
    await User.updateOne({ _id: userId }, { $set: { walletBalance: userOrig.walletBalance } });
    await mongoose.disconnect();
  }
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveTests() : runMockTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
