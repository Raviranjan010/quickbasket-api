/**
 * Phase 2 - Problem 7 Proof:
 * Replays the same webhook 20x in parallel -> 1 Payment, 1 LedgerEntry, cashback once;
 * bad signature -> 401; wrong amount -> 400.
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const config = require('../src/config');
const User = require('../src/models/user.model');
const Order = require('../src/models/order.model');
const Payment = require('../src/models/payment.model');
const LedgerEntry = require('../src/models/ledger-entry.model');
const WalletTransaction = require('../src/models/wallet-transaction.model');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

function sign(raw) {
  return crypto.createHmac('sha256', config.gatewayWebhookSecret).update(raw).digest('hex');
}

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
  const userId = loginJson.data.user.id;
  const balanceBefore = (await User.findById(userId)).walletBalance;

  const store = (await (await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`)).json()).data.find((s) => s.isOpen);
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=20`)).json()).data.items.find((p) => p.stock >= 1);

  const orderRes = await fetch(`${BASE}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      storeId: store.id,
      items: [{ productId: prod.id, quantity: 1, price: prod.price }],
      paymentMethod: 'online',
      deliveryAddress: { line1: 'Problem 7 Webhook Proof', lat: LAT, lng: LNG },
    }),
  });
  assert.equal(orderRes.status, 201);
  const order = (await orderRes.json()).data;

  const ref = `pay_p7_${order.id}_${Date.now()}`;
  const validPayload = {
    event: 'payment.success',
    gatewayRef: ref,
    orderId: order.id,
    amount: order.grandTotal,
  };
  const validRaw = JSON.stringify(validPayload);

  // 1. Forged signature -> 401
  const badSigRes = await fetch(`${BASE}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': 'deadbeef'.repeat(8) },
    body: validRaw,
  });
  assert.equal(badSigRes.status, 401);

  // 2. Wrong amount -> 400
  const wrongAmtRaw = JSON.stringify({ ...validPayload, amount: order.grandTotal + 500 });
  const wrongAmtRes = await fetch(`${BASE}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(wrongAmtRaw) },
    body: wrongAmtRaw,
  });
  assert.equal(wrongAmtRes.status, 400);

  // 3. Replay valid webhook 20x in parallel
  const sig = sign(validRaw);
  const replayResponses = await Promise.all(
    Array.from({ length: 20 }, () =>
      fetch(`${BASE}/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': sig },
        body: validRaw,
      }),
    ),
  );
  for (const r of replayResponses) assert.equal(r.status, 200);

  const [paymentCount, ledgerCount, cashbackTxCount, freshOrder, freshUser] = await Promise.all([
    Payment.countDocuments({ gatewayRef: ref }),
    LedgerEntry.countDocuments({ orderId: order.id }),
    WalletTransaction.countDocuments({ orderId: order.id, reason: 'cashback' }),
    Order.findById(order.id),
    User.findById(userId),
  ]);

  const expectedCashback = Math.round(order.grandTotal * config.cashbackRate);
  assert.equal(paymentCount, 1);
  assert.equal(ledgerCount, 1);
  assert.equal(cashbackTxCount, expectedCashback > 0 ? 1 : 0);
  assert.equal(freshOrder.paymentStatus, 'paid');
  assert.equal(freshOrder.cashbackAmount, expectedCashback);
  assert.equal(freshUser.walletBalance, balanceBefore + expectedCashback);

  console.log('PASS: Problem 7', {
    forgedSigStatus: badSigRes.status,
    wrongAmountStatus: wrongAmtRes.status,
    parallelReplays: 20,
    paymentCount,
    ledgerCount,
    cashbackTxCount,
    expectedCashback,
  });
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('FAIL: Problem 7', err);
  process.exit(1);
});
