/**
 * Verifies Step 2 (Payment webhook signature, amount check, and idempotency).
 *   node scripts/verify-step2-webhook.js          -> in-process mock verification (no DB/server needed)
 *   node scripts/verify-step2-webhook.js --live   -> live HTTP + MongoDB concurrency test (API + MongoDB running)
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const config = require('../src/config');

const BASE = process.env.BASE_URL || 'http://localhost:4000';

function sign(raw) {
  return crypto.createHmac('sha256', config.gatewayWebhookSecret).update(raw).digest('hex');
}

async function runMockTests() {
  const User = require('../src/models/user.model');
  const Order = require('../src/models/order.model');
  const Payment = require('../src/models/payment.model');
  const LedgerEntry = require('../src/models/ledger-entry.model');
  const WalletTransaction = require('../src/models/wallet-transaction.model');
  const paymentsService = require('../src/modules/payments/payments.service');

  const orderId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const vendorId = new mongoose.Types.ObjectId();

  const orderState = {
    _id: orderId,
    userId,
    vendorId,
    paymentMethod: 'online',
    paymentStatus: 'pending',
    grandTotal: 400,
    cashbackAmount: 0,
  };

  const payments = [];
  let ledgerCount = 0;
  let walletIncTotal = 0;
  let walletTxCount = 0;

  Order.findById = async (id) => (String(id) === String(orderId) ? orderState : null);
  Order.findOneAndUpdate = (query, update) => ({
    // Also attach direct await compatibility via mongoose session option
    then: (resolve) => {
      if (String(query._id) === String(orderId) && orderState.paymentStatus !== 'paid') {
        orderState.paymentStatus = update.$set.paymentStatus;
        orderState.cashbackAmount = update.$set.cashbackAmount;
        resolve({ ...orderState });
      } else {
        resolve(null);
      }
    },
  });

  Payment.findOne = (q) => ({
    session: async () => payments.find((p) => p.gatewayRef === q.gatewayRef) || null,
  });
  Payment.create = async (docs) => {
    for (const d of docs) {
      if (payments.some((p) => p.gatewayRef === d.gatewayRef)) {
        const err = new Error('E11000 duplicate key');
        err.code = 11000;
        throw err;
      }
      payments.push(d);
    }
    return docs;
  };
  LedgerEntry.create = async () => {
    ledgerCount++;
  };
  User.updateOne = async (_q, update) => {
    walletIncTotal += update.$inc.walletBalance;
  };
  WalletTransaction.create = async () => {
    walletTxCount++;
  };

  mongoose.startSession = async () => ({
    withTransaction: async (fn) => fn(),
    endSession: async () => {},
  });

  const payload = {
    event: 'payment.success',
    gatewayRef: `pay_${orderId}_1`,
    orderId: String(orderId),
    amount: 400,
  };
  const raw = JSON.stringify(payload);

  // 1. Missing / malformed / wrong-length / wrong-secret signatures -> 401 (no RangeError)
  await assert.rejects(
    () => paymentsService.handleGatewayWebhook({}, raw, payload),
    (e) => e.status === 401,
  );
  await assert.rejects(
    () => paymentsService.handleGatewayWebhook({ 'x-gateway-signature': 'abcd' }, raw, payload),
    (e) => e.status === 401,
  );
  await assert.rejects(
    () => paymentsService.handleGatewayWebhook({ 'x-gateway-signature': 'z'.repeat(64) }, raw, payload),
    (e) => e.status === 401,
  );
  await assert.rejects(
    () =>
      paymentsService.handleGatewayWebhook(
        { 'x-gateway-signature': sign(raw.replace('400', '999')) },
        raw,
        payload,
      ),
    (e) => e.status === 401,
  );

  // 2. Amount mismatch -> 400
  const badAmountPayload = { ...payload, amount: 9999 };
  const badAmountRaw = JSON.stringify(badAmountPayload);
  await assert.rejects(
    () =>
      paymentsService.handleGatewayWebhook(
        { 'x-gateway-signature': sign(badAmountRaw) },
        badAmountRaw,
        badAmountPayload,
      ),
    (e) => e.status === 400 && /amount/i.test(e.message),
  );

  // 3. Valid signed webhook sent 3 times (same ref) + 1 time with a different ref
  const sig = sign(raw);
  for (let i = 0; i < 3; i++) {
    const res = await paymentsService.handleGatewayWebhook({ 'x-gateway-signature': sig }, raw, payload);
    assert.deepEqual(res, { received: true });
  }
  const secondRefPayload = { ...payload, gatewayRef: `pay_${orderId}_2` };
  const secondRefRaw = JSON.stringify(secondRefPayload);
  const res2 = await paymentsService.handleGatewayWebhook(
    { 'x-gateway-signature': sign(secondRefRaw) },
    secondRefRaw,
    secondRefPayload,
  );
  assert.deepEqual(res2, { received: true });

  // 4. Simulate E11000 race on Payment.create
  Payment.findOne = () => ({ session: async () => null });
  const racePayload = { ...payload, gatewayRef: `pay_${orderId}_1` };
  const raceRaw = JSON.stringify(racePayload);
  const raceRes = await paymentsService.handleGatewayWebhook(
    { 'x-gateway-signature': sign(raceRaw) },
    raceRaw,
    racePayload,
  );
  assert.deepEqual(raceRes, { received: true });

  assert.equal(ledgerCount, 1, 'LedgerEntry must be created exactly once');
  assert.equal(walletTxCount, 1, 'WalletTransaction must be created exactly once');
  assert.equal(walletIncTotal, 20, 'Cashback (5% of 400 = 20) must be credited once');
  assert.equal(orderState.paymentStatus, 'paid');

  console.log('Step 2 mock verification passed: signatures enforced, amount checked, retries idempotent.');
}

async function runLiveTests() {
  const User = require('../src/models/user.model');
  const Payment = require('../src/models/payment.model');
  const LedgerEntry = require('../src/models/ledger-entry.model');
  const WalletTransaction = require('../src/models/wallet-transaction.model');
  const Order = require('../src/models/order.model');

  await mongoose.connect(config.mongoUri);
  await Payment.syncIndexes();

  // Log in as light customer 9000000002
  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000002', password: 'password123' }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  const token = loginJson.data.token;
  const userId = loginJson.data.user.id;
  const balanceBefore = (await User.findById(userId)).walletBalance;

  const nearbyRes = await fetch(`${BASE}/stores/nearby?lat=12.9716&lng=77.5946`);
  const nearbyJson = await nearbyRes.json();
  const store = nearbyJson.data.find((s) => s.isOpen);

  const prodRes = await fetch(`${BASE}/stores/${store.id}/products?limit=20`);
  const prodJson = await prodRes.json();
  const prod = prodJson.data.items.find((p) => p.stock >= 1);

  // Place an online order (retry in case Step 3/4 isn't done yet and external integration flakes)
  let order;
  for (let i = 0; i < 6; i++) {
    const oRes = await fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        storeId: store.id,
        items: [{ productId: prod.id, quantity: 1, price: prod.price }],
        paymentMethod: 'online',
        deliveryAddress: { line1: 'Verify Step 2', lat: 12.9716, lng: 77.5946 },
      }),
    });
    if (oRes.status === 201) {
      order = (await oRes.json()).data;
      break;
    }
  }
  assert.ok(order, 'Failed to place test online order');

  const ref = `pay_verify_${order.id}_${Date.now()}`;
  const validPayload = {
    event: 'payment.success',
    gatewayRef: ref,
    orderId: order.id,
    amount: order.grandTotal,
  };
  const validRaw = JSON.stringify(validPayload);

  // 1. Unsigned webhook -> 401
  const rUnsigned = await fetch(`${BASE}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: validRaw,
  });
  assert.equal(rUnsigned.status, 401, 'Unsigned webhook must return 401');

  // 2. Wrong-length signature -> 401
  const rShort = await fetch(`${BASE}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': 'abcd' },
    body: validRaw,
  });
  assert.equal(rShort.status, 401, 'Malformed signature must return 401');

  // 3. Mismatched amount -> 400
  const badAmtRaw = JSON.stringify({ ...validPayload, amount: order.grandTotal + 500 });
  const rBadAmt = await fetch(`${BASE}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(badAmtRaw) },
    body: badAmtRaw,
  });
  assert.equal(rBadAmt.status, 400, 'Mismatched amount must return 400');

  // 4. 5 concurrent signed retries with the same gatewayRef -> all 200, single credit
  const sig = sign(validRaw);
  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${BASE}/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': sig },
        body: validRaw,
      }),
    ),
  );
  for (const r of responses) assert.equal(r.status, 200);

  const [paymentCount, ledgerEntries, walletTxs, freshOrder, freshUser] = await Promise.all([
    Payment.countDocuments({ gatewayRef: ref }),
    LedgerEntry.find({ orderId: order.id }),
    WalletTransaction.find({ orderId: order.id, reason: 'cashback' }),
    Order.findById(order.id),
    User.findById(userId),
  ]);

  const expectedCashback = Math.round(order.grandTotal * config.cashbackRate);
  assert.equal(paymentCount, 1, 'Expected 1 Payment record');
  assert.equal(ledgerEntries.length, 1, 'Expected 1 LedgerEntry record');
  assert.equal(walletTxs.length, expectedCashback > 0 ? 1 : 0, 'Expected 1 cashback WalletTransaction');
  assert.equal(freshOrder.paymentStatus, 'paid');
  assert.equal(freshOrder.cashbackAmount, expectedCashback);
  assert.equal(freshUser.walletBalance, balanceBefore + expectedCashback);

  console.log('Step 2 LIVE verification passed:', {
    orderId: order.id,
    grandTotal: order.grandTotal,
    expectedCashback,
    paymentCount,
    ledgerCount: ledgerEntries.length,
    walletTxCount: walletTxs.length,
  });
  await mongoose.disconnect();
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveTests() : runMockTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
