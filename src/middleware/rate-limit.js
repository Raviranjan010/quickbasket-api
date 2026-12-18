const config = require('../config');
const { redisClient } = require('../config/redis');

/**
 * Creates an IP + phone rate-limiter middleware for auth endpoints.
 * Uses Redis counters when available and falls back to an in-memory Map when Redis is down.
 */
function createAuthRateLimiter(options = {}) {
  const max = options.max ?? config.authRateLimitMax ?? Number(process.env.AUTH_RATE_LIMIT_MAX || 10);
  const windowMs =
    options.windowMs ?? config.authRateLimitWindowMs ?? Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const redis = options.redis || redisClient;
  const memoryStore = new Map();

  function cleanupExpired(now = Date.now()) {
    for (const [key, entry] of memoryStore.entries()) {
      if (entry.expiresAt <= now) {
        memoryStore.delete(key);
      }
    }
  }

  const cleanupTimer = setInterval(() => cleanupExpired(), Math.min(windowMs, 60 * 1000));
  if (cleanupTimer.unref) cleanupTimer.unref();

  async function incrementCounter(key) {
    // 1. Try Redis first; never throw if Redis is down.
    try {
      const redisKey = `qb:ratelimit:${key}`;
      const count = await redis.safeCommand('INCR', redisKey);
      if (typeof count === 'number') {
        let ttlMs = await redis.safeCommand('PTTL', redisKey);
        if (typeof ttlMs !== 'number' || ttlMs < 0) {
          await redis.safeCommand('PEXPIRE', redisKey, String(windowMs));
          ttlMs = windowMs;
        }
        return { count, resetAfterMs: ttlMs };
      }
    } catch {
      // Fall through to in-memory limiter
    }

    // 2. In-memory fallback
    const now = Date.now();
    if (memoryStore.size > 1000) cleanupExpired(now);

    const existing = memoryStore.get(key);
    if (!existing || existing.expiresAt <= now) {
      const entry = { count: 1, expiresAt: now + windowMs };
      memoryStore.set(key, entry);
      return { count: 1, resetAfterMs: windowMs };
    }

    existing.count += 1;
    return { count: existing.count, resetAfterMs: Math.max(1000, existing.expiresAt - now) };
  }

  async function middleware(req, res, next) {
    if (process.env.NODE_ENV === 'test' && process.env.AUTH_RATE_LIMIT_FORCE !== 'true') {
      return next();
    }

    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const phone =
      req.body && typeof req.body.phone === 'string' && req.body.phone.trim()
        ? req.body.phone.trim()
        : 'unknown';
    const key = `auth:${req.path}:${ip}:${phone}`;

    try {
      const { count, resetAfterMs } = await incrementCounter(key);
      if (count > max) {
        const retryAfterSec = Math.max(1, Math.ceil(resetAfterMs / 1000));
        res.set('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          success: false,
          message: 'Too many attempts. Please try again later.',
        });
      }
    } catch {
      // Fail open so rate-limiter errors never block legitimate traffic
    }

    return next();
  }

  middleware._memoryStore = memoryStore;
  middleware._cleanupExpired = cleanupExpired;
  middleware._stopCleanup = () => clearInterval(cleanupTimer);
  return middleware;
}

const authRateLimiter = createAuthRateLimiter();

module.exports = { createAuthRateLimiter, authRateLimiter };
