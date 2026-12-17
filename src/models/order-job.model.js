const { Schema, model, Types } = require('mongoose');

/**
 * Durable outbox record for post-order side effects (notifications, invoice, rider).
 * Combined with Redis for fast dispatch, ensuring no job is silently lost if Redis
 * is down and no succeeded side effect runs twice on retry.
 */
const orderJobSchema = new Schema(
  {
    orderId: { type: Types.ObjectId, ref: 'Order', required: true },
    type: {
      type: String,
      enum: ['send_order_placed', 'send_store_new_order', 'generate_invoice', 'assign_rider'],
      required: true,
    },
    status: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'dead'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    nextRunAt: { type: Date, default: Date.now },
    lockedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

orderJobSchema.index({ orderId: 1, type: 1 }, { unique: true });
orderJobSchema.index({ status: 1, nextRunAt: 1 });

module.exports = model('OrderJob', orderJobSchema);
