/**
 * Phase 2 - Problem 10 Proof:
 * - Login rate limit returns 429 + Retry-After
 * - Product details expose no passwordHash/phone/walletBalance/fcmToken
 * - Error responses contain no stack trace and no x-powered-by header
 * - Client price tampering on POST /orders is rejected with 400
 */
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function main() {
  // 1. Login rate limit -> 429
  const dummyPhone = `97${String(Date.now()).slice(-8)}`;
  for (let i = 1; i <= 10; i++) {
    const r = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: dummyPhone, password: 'wrongpassword' }),
    });
    assert.equal(r.status, 401);
  }
  const rlRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: dummyPhone, password: 'wrongpassword' }),
  });
  const rlBody = await rlRes.json();
  assert.equal(rlRes.status, 429);
  assert.equal(rlBody.success, false);
  assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);
  assert.equal(rlRes.headers.get('x-powered-by'), null);

  // 2. Product details leak check
  const store = (await (await fetch(`${BASE}/stores/nearby?lat=${LAT}&lng=${LNG}`)).json()).data.find((s) => s.isOpen);
  const prod = (await (await fetch(`${BASE}/stores/${store.id}/products?limit=5`)).json()).data.items[0];
  const detailRes = await fetch(`${BASE}/products/${prod.id}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()).data;
  for (const forbiddenField of ['passwordHash', 'phone', 'email', 'walletBalance', 'fcmToken']) {
    assert.equal(detail.store[forbiddenField], undefined, `Leaked field: ${forbiddenField}`);
  }

  // 3. Error response has no stack trace
  const notFoundRes = await fetch(`${BASE}/stores/not-a-valid-id`);
  const notFoundBody = await notFoundRes.json();
  assert.equal(notFoundRes.status, 404);
  assert.equal('stack' in notFoundBody, false, 'Error response must not expose stack');

  // 4. Client price tampering rejected
  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '9000000002', password: 'password123' }),
  });
  const token = (await loginRes.json()).data.token;
  const tamperRes = await fetch(`${BASE}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      storeId: store.id,
      items: [{ productId: prod.id, quantity: 1, price: 1 }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: 'Tamper Check', lat: LAT, lng: LNG },
    }),
  });
  assert.equal(tamperRes.status, 400);

  console.log('PASS: Problem 10', {
    rateLimitStatus: rlRes.status,
    retryAfter: rlRes.headers.get('retry-after'),
    xPoweredBy: rlRes.headers.get('x-powered-by'),
    leakedFieldsInStore: 0,
    errorStackPresent: 'stack' in notFoundBody,
    priceTamperStatus: tamperRes.status,
  });
}

main().catch((err) => {
  console.error('FAIL: Problem 10', err);
  process.exit(1);
});
