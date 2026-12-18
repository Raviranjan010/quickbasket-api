/**
 * Phase 2 - Problem 9 Proof:
 * Customer B requesting Customer A's order -> 403 Forbidden.
 */
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || 'http://localhost:4000';

async function login(phone) {
  const res = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, password: 'password123' }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json.data.token;
}

async function main() {
  const tokenA = await login('9000000002');
  const tokenB = await login('9000000003');

  const ordersA = await (await fetch(`${BASE}/orders?limit=1`, { headers: { authorization: `Bearer ${tokenA}` } })).json();
  assert.ok(ordersA.data.items.length > 0, 'Customer A needs at least 1 order');
  const orderAId = ordersA.data.items[0].id;

  const ownerRes = await fetch(`${BASE}/orders/${orderAId}`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(ownerRes.status, 200, 'Owner must be able to read own order');

  const idorRes = await fetch(`${BASE}/orders/${orderAId}`, {
    headers: { authorization: `Bearer ${tokenB}` },
  });
  const idorBody = await idorRes.json();
  assert.equal(idorRes.status, 403, `Expected 403 IDOR block, got ${idorRes.status}`);
  assert.equal(idorBody.success, false);

  const payInitRes = await fetch(`${BASE}/payments/initiate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
    body: JSON.stringify({ orderId: orderAId }),
  });
  assert.equal(payInitRes.status, 403, `Expected 403 on payment initiate IDOR, got ${payInitRes.status}`);

  console.log('PASS: Problem 9', {
    orderId: orderAId,
    ownerStatus: ownerRes.status,
    otherCustomerOrderStatus: idorRes.status,
    otherCustomerPayInitStatus: payInitRes.status,
  });
}

main().catch((err) => {
  console.error('FAIL: Problem 9', err);
  process.exit(1);
});
