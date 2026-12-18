/**
 * Verifies Phase 1a (Auth login/register rate limiting with Redis + Map fallback).
 *   node scripts/verify-step1a-rate-limit.js          -> in-process mock verification
 *   node scripts/verify-step1a-rate-limit.js --live   -> live HTTP verification against running API
 */
const assert = require('node:assert/strict');
const { createAuthRateLimiter } = require('../src/middleware/rate-limit');

const BASE = process.env.BASE_URL || 'http://localhost:4000';

function makeReq(path, ip, phone) {
  return { path, ip, body: { phone } };
}

function makeRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    set(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function runMockTests() {
  // 1. Redis UP simulation
  const redisStore = new Map();
  const fakeRedis = {
    safeCommand: async (cmd, key, arg) => {
      if (cmd === 'INCR') {
        const entry = redisStore.get(key) || { val: 0, exp: 0 };
        entry.val += 1;
        redisStore.set(key, entry);
        return entry.val;
      }
      if (cmd === 'PTTL') {
        const entry = redisStore.get(key);
        return entry && entry.exp ? Math.max(1, entry.exp - Date.now()) : -1;
      }
      if (cmd === 'PEXPIRE') {
        const entry = redisStore.get(key);
        if (entry) entry.exp = Date.now() + Number(arg);
        return 1;
      }
      return null;
    },
  };

  const limiterRedis = createAuthRateLimiter({ max: 10, windowMs: 60_000, redis: fakeRedis });
  for (let i = 1; i <= 10; i++) {
    let calledNext = false;
    const res = makeRes();
    await limiterRedis(makeReq('/login', '1.2.3.4', '9000000001'), res, () => {
      calledNext = true;
    });
    assert.equal(calledNext, true, `Attempt ${i} should pass`);
  }
  {
    let calledNext = false;
    const res = makeRes();
    await limiterRedis(makeReq('/login', '1.2.3.4', '9000000001'), res, () => {
      calledNext = true;
    });
    assert.equal(calledNext, false);
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.success, false);
    assert.ok(typeof res.body.message === 'string' && res.body.message.length > 0);
    assert.ok(Number(res.headers['retry-after']) >= 1, 'Retry-After header must be set');
  }
  limiterRedis._stopCleanup();

  // 2. Redis DOWN fallback -> in-memory Map + expired cleanup
  const downRedis = {
    safeCommand: async () => null,
  };
  const limiterMem = createAuthRateLimiter({ max: 10, windowMs: 50, redis: downRedis });
  for (let i = 1; i <= 10; i++) {
    let calledNext = false;
    await limiterMem(makeReq('/register', '5.6.7.8', '9000000002'), makeRes(), () => {
      calledNext = true;
    });
    assert.equal(calledNext, true);
  }
  {
    const res = makeRes();
    await limiterMem(makeReq('/register', '5.6.7.8', '9000000002'), res, () => {});
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.success, false);
    assert.ok(Number(res.headers['retry-after']) >= 1);
  }

  // Wait for windowMs to expire, verify cleanup purges entry and requests pass again
  await new Promise((r) => setTimeout(r, 80));
  limiterMem._cleanupExpired();
  assert.equal(limiterMem._memoryStore.size, 0, 'Expired entries must be purged from Map');
  {
    let calledNext = false;
    await limiterMem(makeReq('/register', '5.6.7.8', '9000000002'), makeRes(), () => {
      calledNext = true;
    });
    assert.equal(calledNext, true, 'Request after window expiry must pass');
  }
  limiterMem._stopCleanup();

  console.log('Phase 1a mock verification passed: Redis rate limit, Map fallback, 429 + Retry-After, cleanup.');
}

async function runLiveTests() {
  const loginPhone = `99${String(Date.now()).slice(-8)}`;
  for (let i = 1; i <= 10; i++) {
    const r = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: loginPhone, password: 'wrongpassword' }),
    });
    assert.equal(r.status, 401, `Login attempt ${i} expected 401, got ${r.status}`);
  }
  const blockedLogin = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: loginPhone, password: 'wrongpassword' }),
  });
  const blockedBody = await blockedLogin.json();
  assert.equal(blockedLogin.status, 429, `Expected 429 on 11th login, got ${blockedLogin.status}`);
  assert.equal(blockedBody.success, false);
  assert.ok(typeof blockedBody.message === 'string');
  assert.ok(Number(blockedLogin.headers.get('retry-after')) >= 1);

  const regPhone = `98${String(Date.now()).slice(-8)}`;
  for (let i = 1; i <= 10; i++) {
    const r = await fetch(`${BASE}/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Rate Test', phone: regPhone, password: 'short' }),
    });
    assert.equal(r.status, 400, `Register attempt ${i} expected 400, got ${r.status}`);
  }
  const blockedReg = await fetch(`${BASE}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Rate Test', phone: regPhone, password: 'short' }),
  });
  assert.equal(blockedReg.status, 429, `Expected 429 on 11th register, got ${blockedReg.status}`);
  assert.ok(Number(blockedReg.headers.get('retry-after')) >= 1);

  console.log('Phase 1a LIVE verification passed:', {
    loginBlockedAtAttempt: 11,
    loginRetryAfterSec: blockedLogin.headers.get('retry-after'),
    registerBlockedAtAttempt: 11,
    registerRetryAfterSec: blockedReg.headers.get('retry-after'),
  });
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveTests() : runMockTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
