const crypto = require('crypto');
const mongoose = require('mongoose');
const { Types } = mongoose;
const config = require('../../config');
const User = require('../../models/user.model');
const Order = require('../../models/order.model');
const Payment = require('../../models/payment.model');
const LedgerEntry = require('../../models/ledger-entry.model');
const WalletTransaction = require('../../models/wallet-transaction.model');
const { badRequest, unauthorized, notFound, forbidden } = require('../../utils/http-error');

/**
 * Verifies the HMAC-SHA256 `x-gateway-signature` header against the raw request body.
 * Checks hex format and buffer byte length before `timingSafeEqual` to avoid RangeError.
 */
function verifyWebhookSignature(headers, rawBody) {
  const signature = headers && headers['x-gateway-signature'];
  if (typeof signature !== 'string' || !signature || typeof rawBody !== 'string') {
    throw unauthorized('Missing webhook signature');
  }
  if (signature.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(signature)) {
    throw unauthorized('Invalid webhook signature');
  }

  const provided = Buffer.from(signature, 'hex');
  const expected = crypto
    .createHmac('sha256', config.gatewayWebhookSecret)
    .update(rawBody)
    .digest();

  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    throw unauthorized('Invalid webhook signature');
  }
}

/**
 * Customer starts an online payment. In production this creates an order at the
 * gateway; here it just returns what the app would pass to the gateway SDK.
 */
async function initiatePayment(customer, { orderId }) {
  if (!orderId || !Types.ObjectId.isValid(orderId)) throw badRequest('valid orderId is required');
  const order = await Order.findById(orderId);
  if (!order) throw notFound('Order not found');
  if (String(order.userId) !== String(customer._id)) throw forbidden();
  if (order.paymentMethod !== 'online') throw badRequest('Order is not an online payment order');
  if (order.paymentStatus === 'paid') throw badRequest('Order is already paid');

  return {
    orderId: String(order._id),
    amount: order.grandTotal,
    gatewayRef: `pay_${order._id}_${Date.now()}`,
  };
}

/**
 * Called by the payment gateway when a payment succeeds or fails.
 * Body: { event: 'payment.success' | 'payment.failed', gatewayRef, orderId, amount }
 * The gateway signs the raw body with HMAC-SHA256 using GATEWAY_WEBHOOK_SECRET
 * and sends it in the `x-gateway-signature` header (hex).
 * The gateway retries a webhook until it gets a 2xx response.
 */
async function handleGatewayWebhook(headers, rawBody, body) {
  verifyWebhookSignature(headers, rawBody);

  const { event, gatewayRef, orderId, amount } = body || {};
  if (
    typeof event !== 'string' ||
    typeof gatewayRef !== 'string' ||
    !gatewayRef.trim() ||
    typeof orderId !== 'string' ||
    !Types.ObjectId.isValid(orderId) ||
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw badRequest('invalid webhook payload');
  }

  if (event !== 'payment.success' && event !== 'payment.failed') {
    return { received: true, ignored: true };
  }

  const order = await Order.findById(orderId);
  if (!order) throw notFound('Order not found');
  if (order.paymentMethod !== 'online') throw badRequest('Order is not an online payment order');
  if (Math.round(amount * 100) !== Math.round(order.grandTotal * 100)) {
    throw badRequest('Webhook amount does not match order total');
  }

  const session = await mongoose.startSession();
  try {
    try {
      await session.withTransaction(async () => {
        const existingPayment = await Payment.findOne({ gatewayRef }).session(session);
        if (existingPayment) return;

        if (event === 'payment.failed') {
          await Payment.create(
            [{ orderId: order._id, gatewayRef, amount, status: 'failed', raw: body }],
            { session },
          );
          await Order.updateOne(
            { _id: order._id, paymentStatus: 'pending' },
            { $set: { paymentStatus: 'failed' } },
            { session },
          );
          return;
        }

        await Payment.create(
          [{ orderId: order._id, gatewayRef, amount, status: 'success', raw: body }],
          { session },
        );

        const cashback = Math.round(order.grandTotal * config.cashbackRate);
        const transitioned = await Order.findOneAndUpdate(
          { _id: order._id, paymentStatus: { $ne: 'paid' } },
          { $set: { paymentStatus: 'paid', cashbackAmount: cashback } },
          { session, new: true },
        );

        // Only credit store ledger and customer cashback once on the pending/failed -> paid transition.
        if (!transitioned) return;

        const vendorShare = Math.round(order.grandTotal * (1 - config.vendorCommissionRate) * 100) / 100;
        await LedgerEntry.create(
          [
            {
              vendorId: order.vendorId,
              orderId: order._id,
              type: 'credit',
              amount: vendorShare,
              note: `Online payment ${gatewayRef}`,
            },
          ],
          { session },
        );

        if (cashback > 0) {
          await User.updateOne({ _id: order.userId }, { $inc: { walletBalance: cashback } }, { session });
          await WalletTransaction.create(
            [
              {
                userId: order.userId,
                orderId: order._id,
                type: 'credit',
                amount: cashback,
                reason: 'cashback',
              },
            ],
            { session },
          );
        }
      });
    } catch (err) {
      if (err && err.code === 11000) {
        return { received: true };
      }
      throw err;
    }

    return { received: true };
  } finally {
    await session.endSession();
  }
}

module.exports = { initiatePayment, handleGatewayWebhook, verifyWebhookSignature };
