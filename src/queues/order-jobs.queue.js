const { RedisClient } = require('../config/redis');
const Order = require('../models/order.model');
const User = require('../models/user.model');
const OrderJob = require('../models/order-job.model');
const notificationClient = require('../integrations/notification.client');
const invoiceClient = require('../integrations/invoice.client');
const riderClient = require('../integrations/rider.client');

const JOB_TYPES = ['send_order_placed', 'send_store_new_order', 'generate_invoice', 'assign_rider'];
const REDIS_READY_KEY = 'qb:order_jobs:ready';
const REDIS_DELAYED_KEY = 'qb:order_jobs:delayed';
const LOCK_TIMEOUT_MS = 30000;

function buildOrderJobs(orderId) {
  const now = new Date();
  return JOB_TYPES.map((type) => ({
    orderId,
    type,
    status: 'pending',
    attempts: 0,
    maxAttempts: 5,
    nextRunAt: now,
  }));
}

class OrderJobsQueue {
  constructor(opts = {}) {
    this.redis = opts.redis || new RedisClient();
    this.concurrency = opts.concurrency || 10;
    this.pollIntervalMs = opts.pollIntervalMs || 200;
    this.dbSweepIntervalMs = opts.dbSweepIntervalMs || 1000;
    this.baseBackoffMs = opts.baseBackoffMs || 300;
    this.maxBackoffMs = opts.maxBackoffMs || 30000;

    this.inFlight = new Set();
    this.pollTimer = null;
    this.lastDbSweepAt = 0;
    this.stopped = false;
    this.ticking = false;
  }

  async enqueue(jobs) {
    if (!jobs || jobs.length === 0) return;
    const ids = jobs.map((j) => String(j._id));
    await this.redis.safeCommand('LPUSH', REDIS_READY_KEY, ...ids);
    if (!this.stopped && this.pollTimer) {
      setImmediate(() => this._tick().catch(() => {}));
    }
  }

  start() {
    if (this.pollTimer) return;
    this.stopped = false;
    this.pollTimer = setInterval(() => {
      this._tick().catch((err) => {
        console.error('[order-jobs] worker tick error:', err.message);
      });
    }, this.pollIntervalMs);
    if (this.pollTimer.unref) this.pollTimer.unref();
    setImmediate(() => this._tick().catch(() => {}));
  }

  async stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
    await this.redis.close();
  }

  async _promoteDelayedJobs() {
    const nowMs = Date.now();
    const dueIds = await this.redis.safeCommand(
      'ZRANGEBYSCORE',
      REDIS_DELAYED_KEY,
      '-inf',
      String(nowMs),
      'LIMIT',
      '0',
      '20',
    );
    if (!Array.isArray(dueIds) || dueIds.length === 0) return;
    for (const id of dueIds) {
      const removed = await this.redis.safeCommand('ZREM', REDIS_DELAYED_KEY, id);
      if (removed === 1) {
        await this.redis.safeCommand('LPUSH', REDIS_READY_KEY, id);
      }
    }
  }

  async _tick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      await this._promoteDelayedJobs();

      let poppedAny = false;
      while (!this.stopped && this.inFlight.size < this.concurrency) {
        const jobId = await this.redis.safeCommand('RPOP', REDIS_READY_KEY);
        if (!jobId) break;
        poppedAny = true;
        this._spawnJob(jobId);
      }

      // MongoDB outbox sweep ensures zero lost jobs when Redis is down or after crash recovery.
      const now = Date.now();
      if (!poppedAny && now - this.lastDbSweepAt >= this.dbSweepIntervalMs) {
        this.lastDbSweepAt = now;
        const slots = this.concurrency - this.inFlight.size;
        if (slots > 0) {
          const cutoff = new Date(now);
          const staleLock = new Date(now - LOCK_TIMEOUT_MS);
          const dueJobs = await OrderJob.find({
            $or: [
              { status: 'pending', nextRunAt: { $lte: cutoff } },
              { status: 'processing', lockedAt: { $lt: staleLock } },
            ],
          })
            .sort({ nextRunAt: 1 })
            .limit(slots)
            .select('_id')
            .lean();

          for (const j of dueJobs) {
            if (this.stopped || this.inFlight.size >= this.concurrency) break;
            this._spawnJob(String(j._id));
          }
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  _spawnJob(jobId) {
    const p = this.processJobById(jobId)
      .catch((err) => {
        console.error(`[order-jobs] unexpected failure for job ${jobId}:`, err);
      })
      .finally(() => {
        this.inFlight.delete(p);
      });
    this.inFlight.add(p);
  }

  async processJobById(jobId) {
    const now = new Date();
    const staleLock = new Date(now.getTime() - LOCK_TIMEOUT_MS);
    const job = await OrderJob.findOneAndUpdate(
      {
        _id: jobId,
        $or: [
          { status: 'pending', nextRunAt: { $lte: now } },
          { status: 'processing', lockedAt: { $lt: staleLock } },
        ],
      },
      { $set: { status: 'processing', lockedAt: now } },
      { new: true },
    );
    if (!job) return false;

    try {
      const order = await Order.findById(job.orderId);
      if (!order) {
        await OrderJob.updateOne(
          { _id: job._id },
          { $set: { status: 'dead', lockedAt: null, lastError: 'Order not found' } },
        );
        return false;
      }

      if (job.type === 'send_order_placed') {
        const customer = await User.findById(order.userId).select('phone').lean();
        await notificationClient.sendOrderPlaced(order, customer || { phone: 'unknown' });
      } else if (job.type === 'send_store_new_order') {
        await notificationClient.sendStoreNewOrder(order);
      } else if (job.type === 'generate_invoice') {
        if (!order.invoiceNumber) {
          const invoice = await invoiceClient.generateInvoice(order);
          await Order.updateOne(
            { _id: order._id, invoiceNumber: null },
            { $set: { invoiceNumber: invoice.invoiceNumber } },
          );
        }
      } else if (job.type === 'assign_rider') {
        if (!order.riderName) {
          const rider = await riderClient.assignRider(order);
          await Order.updateOne(
            { _id: order._id, riderName: null },
            { $set: { riderName: rider.riderName } },
          );
        }
      }

      await OrderJob.updateOne(
        { _id: job._id },
        { $set: { status: 'completed', lockedAt: null, completedAt: new Date(), lastError: null } },
      );
      return true;
    } catch (err) {
      const attempts = (job.attempts || 0) + 1;
      const isDead = attempts >= (job.maxAttempts || 5);
      const jitter = Math.floor(Math.random() * 100);
      const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (attempts - 1)) + jitter;
      const nextRunAt = new Date(Date.now() + delayMs);

      console.error(
        `[order-jobs] job ${job._id} (${job.type}) for order ${job.orderId} failed ` +
          `(attempt ${attempts}/${job.maxAttempts || 5}): ${err.message}`,
      );

      await OrderJob.updateOne(
        { _id: job._id },
        {
          $set: {
            status: isDead ? 'dead' : 'pending',
            attempts,
            nextRunAt,
            lockedAt: null,
            lastError: err.message,
          },
        },
      );

      if (!isDead) {
        await this.redis.safeCommand('ZADD', REDIS_DELAYED_KEY, String(nextRunAt.getTime()), String(job._id));
      }
      return false;
    }
  }
}

const orderJobsQueue = new OrderJobsQueue();

module.exports = { OrderJobsQueue, orderJobsQueue, buildOrderJobs, JOB_TYPES };
