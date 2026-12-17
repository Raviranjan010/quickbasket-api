const { redisClient } = require('../config/redis');

const inFlight = new Map();

/**
 * Reads JSON from Redis, or runs `loader` once (with in-flight singleflight deduplication)
 * and stores the result for `ttlSec` seconds.
 * If Redis is down or throws, falls back to `loader()` seamlessly without throwing.
 */
async function getOrSetJson(key, ttlSec, loader) {
  try {
    const cached = await redisClient.safeCommand('GET', key);
    if (typeof cached === 'string') {
      try {
        return JSON.parse(cached);
      } catch {
        // Ignore malformed cache payload and recompute
      }
    }
  } catch {
    // Fallback to DB on any Redis failure
  }

  if (inFlight.has(key)) {
    return inFlight.get(key);
  }

  const promise = (async () => {
    const data = await loader();
    try {
      await redisClient.safeCommand('SET', key, JSON.stringify(data), 'EX', String(ttlSec));
    } catch {
      // Ignore cache write errors when Redis is down
    }
    return data;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, promise);
  return promise;
}

async function getVersion(versionKey) {
  try {
    const v = await redisClient.safeCommand('GET', versionKey);
    return v || '0';
  } catch {
    return '0';
  }
}

async function bumpVersion(versionKey) {
  try {
    await redisClient.safeCommand('INCR', versionKey);
  } catch {
    // Ignore cache invalidation errors when Redis is down
  }
}

async function delKey(key) {
  try {
    await redisClient.safeCommand('DEL', key);
  } catch {
    // Ignore cache delete errors when Redis is down
  }
}

async function invalidateStoreAndHome(storeId, { includeCategories = false } = {}) {
  const ops = [bumpVersion('qb:v:home')];
  if (storeId) ops.push(bumpVersion(`qb:v:store:${storeId}`));
  if (includeCategories) ops.push(delKey('qb:categories'));
  await Promise.allSettled(ops);
}

module.exports = {
  getOrSetJson,
  getVersion,
  bumpVersion,
  delKey,
  invalidateStoreAndHome,
};
