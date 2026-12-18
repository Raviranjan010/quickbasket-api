const crypto = require('crypto');
const mongoose = require('mongoose');
const { Types } = mongoose;
const User = require('../../models/user.model');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const Order = require('../../models/order.model');
const OrderItem = require('../../models/order-item.model');
const Payment = require('../../models/payment.model');
const WalletTransaction = require('../../models/wallet-transaction.model');
const OrderJob = require('../../models/order-job.model');
const Counter = require('../../models/counter.model');
const { orderJobsQueue, buildOrderJobs } = require('../../queues/order-jobs.queue');
const { invalidateStoreAndHome } = require('../../utils/cache');
const { haversineKm, deliveryFeeForKm } = require('../../utils/geo');
const { badRequest, notFound, forbidden, conflict } = require('../../utils/http-error');

function hashOrderPayload(body) {
  const normalized = {
    storeId: String(body.storeId),
    paymentMethod: body.paymentMethod,
    deliveryAddress: {
      line1: body.deliveryAddress.line1.trim(),
      lat: body.deliveryAddress.lat,
      lng: body.deliveryAddress.lng,
    },
    items: body.items.map((it) => ({
      productId: String(it.productId),
      quantity: it.quantity,
      price: it.price ?? null,
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

async function nextOrderNumber() {
  const existing = await Counter.findOneAndUpdate(
    { _id: 'orderNumber' },
    { $inc: { seq: 1 } },
    { new: true },
  );
  if (existing) {
    return `QB${existing.seq}`;
  }

  // First-time counter initialization safely past any existing seeded/test orders.
  const [count, latest] = await Promise.all([
    Order.countDocuments(),
    Order.findOne({ orderNumber: /^QB\d+$/ }).sort({ createdAt: -1 }).select('orderNumber').lean(),
  ]);
  const latestNum = latest ? Number(latest.orderNumber.slice(2)) : 100000;
  const initialBase = Math.max(100000 + count, Number.isFinite(latestNum) ? latestNum : 100000) + 100;

  await Counter.updateOne(
    { _id: 'orderNumber' },
    { $setOnInsert: { seq: initialBase } },
    { upsert: true },
  );
  const created = await Counter.findOneAndUpdate(
    { _id: 'orderNumber' },
    { $inc: { seq: 1 } },
    { new: true },
  );
  return `QB${created.seq}`;
}

function validatePlaceOrder(body) {
  const { storeId, items, paymentMethod, deliveryAddress } = body || {};
  if (!storeId || !Types.ObjectId.isValid(storeId)) throw badRequest('valid storeId is required');
  if (!Array.isArray(items) || items.length === 0) throw badRequest('items are required');
  for (const it of items) {
    if (!it.productId || !Types.ObjectId.isValid(it.productId)) throw badRequest('invalid productId');
    if (!Number.isInteger(it.quantity) || it.quantity < 1) throw badRequest('invalid quantity');
  }
  if (!['wallet', 'online', 'cod'].includes(paymentMethod)) throw badRequest('invalid paymentMethod');
  if (
    !deliveryAddress ||
    typeof deliveryAddress.line1 !== 'string' ||
    !deliveryAddress.line1.trim() ||
    !Number.isFinite(deliveryAddress.lat) ||
    deliveryAddress.lat < -90 ||
    deliveryAddress.lat > 90 ||
    !Number.isFinite(deliveryAddress.lng) ||
    deliveryAddress.lng < -180 ||
    deliveryAddress.lng > 180
  ) {
    throw badRequest('deliveryAddress with line1, lat, lng is required');
  }
}

/**
 * Places an order.
 * Body: { storeId, items: [{ productId, quantity, price }], paymentMethod, deliveryAddress: { line1, lat, lng } }
 * `price` is the price the app showed the customer on the product screen.
 */
async function placeOrder(customer, body, idempotencyKey) {
  validatePlaceOrder(body);

  let normKey = null;
  let requestHash = null;
  if (idempotencyKey !== undefined && idempotencyKey !== null && idempotencyKey !== '') {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length > 128) {
      throw badRequest('Invalid Idempotency-Key');
    }
    normKey = idempotencyKey.trim();
    requestHash = hashOrderPayload(body);
    const existing = await Order.findOne({ userId: customer._id, idempotencyKey: normKey }).lean();
    if (existing) {
      if (existing.idempotencyHash && existing.idempotencyHash !== requestHash) {
        throw conflict('Idempotency-Key already used with a different request payload');
      }
      const store = await User.findById(existing.vendorId).select('storeName').lean();
      const summary = formatOrderSummary(existing, store);
      Object.defineProperty(summary, '_replayed', { value: true, enumerable: false });
      return summary;
    }
  }

  const { storeId, items, paymentMethod, deliveryAddress } = body;

  const store = await User.findById(storeId);
  if (!store || store.role !== 'vendor' || !store.isActive) throw notFound('Store not found');
  if (!store.isOpen) throw badRequest('Store is closed');

  const distanceKm = haversineKm(deliveryAddress.lat, deliveryAddress.lng, store.storeLat, store.storeLng);
  if (distanceKm > (store.storeRadiusKm || 8)) throw badRequest('Store does not deliver to this address');

  // 1. Validate products, prices, and merge duplicate product lines
  const linesByProductId = new Map();
  let itemTotal = 0;
  for (const it of items) {
    const product = await Product.findById(it.productId);
    if (!product || product.status !== 'active' || String(product.vendorId) !== String(store._id)) {
      throw badRequest(`Product ${it.productId} is not available in this store`);
    }

    // Never trust client-supplied prices; always compute totals from DB product.price.
    if (it.price !== undefined && it.price !== null) {
      if (typeof it.price !== 'number' || !Number.isFinite(it.price) || it.price <= 0) {
        throw badRequest('invalid item price');
      }
      if (it.price !== product.price) {
        throw badRequest(`Price for ${product.name} has changed, please refresh your cart`);
      }
    }

    const unitPrice = product.price;
    const pid = String(product._id);
    const existingLine = linesByProductId.get(pid);
    if (existingLine) {
      existingLine.quantity += it.quantity;
    } else {
      linesByProductId.set(pid, { product, quantity: it.quantity, unitPrice });
    }
    itemTotal += unitPrice * it.quantity;
  }

  const lines = Array.from(linesByProductId.values());
  // Sort by productId so concurrent multi-item orders acquire inventory locks in a consistent order.
  const sortedLines = [...lines].sort((a, b) => String(a.product._id).localeCompare(String(b.product._id)));

  const deliveryFee = deliveryFeeForKm(distanceKm);
  const grandTotal = itemTotal + deliveryFee;

  // 2-4. Atomically decrement stock, debit wallet (if chosen), and persist order inside a transaction
  const orderNumber = await nextOrderNumber();
  const session = await mongoose.startSession();
  let order;
  let jobs = [];
  try {
    await session.withTransaction(async () => {
      for (const l of sortedLines) {
        const updatedInv = await Inventory.findOneAndUpdate(
          { productId: l.product._id, stock: { $gte: l.quantity } },
          { $inc: { stock: -l.quantity } },
          { session, new: true },
        );
        if (!updatedInv) {
          throw badRequest(`${l.product.name} is out of stock`);
        }
      }

      let paymentStatus = 'pending';
      if (paymentMethod === 'wallet') {
        const updatedUser = await User.findOneAndUpdate(
          { _id: customer._id, walletBalance: { $gte: grandTotal } },
          { $inc: { walletBalance: -grandTotal } },
          { session, new: true },
        );
        if (!updatedUser) {
          throw badRequest('Insufficient wallet balance');
        }
        paymentStatus = 'paid';
      }

      const orderDoc = {
        orderNumber,
        userId: customer._id,
        vendorId: store._id,
        paymentMethod,
        paymentStatus,
        itemTotal,
        deliveryFee,
        grandTotal,
        deliveryAddress,
      };
      if (normKey) {
        orderDoc.idempotencyKey = normKey;
        orderDoc.idempotencyHash = requestHash;
      }

      const [createdOrder] = await Order.create([orderDoc], { session });
      order = createdOrder;

      await OrderItem.insertMany(
        lines.map((l) => ({
          orderId: order._id,
          productId: l.product._id,
          name: l.product.name,
          price: l.unitPrice,
          quantity: l.quantity,
          lineTotal: l.unitPrice * l.quantity,
        })),
        { session },
      );

      if (paymentMethod === 'wallet') {
        await WalletTransaction.create(
          [
            {
              userId: customer._id,
              orderId: order._id,
              type: 'debit',
              amount: grandTotal,
              reason: 'order_payment',
            },
          ],
          { session },
        );
      }

      jobs = await OrderJob.insertMany(buildOrderJobs(order._id), { session });
    });
  } catch (err) {
    if (err && err.code === 11000 && normKey) {
      const existing = await Order.findOne({ userId: customer._id, idempotencyKey: normKey }).lean();
      if (existing) {
        if (existing.idempotencyHash && existing.idempotencyHash !== requestHash) {
          throw conflict('Idempotency-Key already used with a different request payload');
        }
        const summary = formatOrderSummary(existing, store);
        Object.defineProperty(summary, '_replayed', { value: true, enumerable: false });
        return summary;
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }

  // Enqueue to Redis and invalidate cached store/home stock views after commit.
  await Promise.allSettled([
    orderJobsQueue.enqueue(jobs),
    invalidateStoreAndHome(String(store._id)),
  ]);

  return formatOrderSummary(order, store);
}

function formatOrderSummary(order, store) {
  return {
    id: String(order._id),
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    itemTotal: order.itemTotal,
    deliveryFee: order.deliveryFee,
    grandTotal: order.grandTotal,
    store: store ? { id: String(store._id), name: store.storeName } : null,
    invoiceNumber: order.invoiceNumber,
    riderName: order.riderName,
    createdAt: order.createdAt,
  };
}

/** Logged-in customer's order history, newest first. Query: page, limit */
async function listMyOrders(customer, query) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));

  const filter = { userId: customer._id };
  const [orders, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  if (orders.length === 0) {
    return { items: [], page, limit, total };
  }

  const orderIds = orders.map((o) => o._id);
  const vendorIds = [...new Set(orders.map((o) => String(o.vendorId)))].map(
    (id) => new Types.ObjectId(id),
  );

  const [allItems, stores] = await Promise.all([
    OrderItem.find({ orderId: { $in: orderIds } })
      .select('orderId name quantity')
      .lean(),
    User.find({ _id: { $in: vendorIds } })
      .select('storeName')
      .lean(),
  ]);

  const storeById = new Map(stores.map((s) => [String(s._id), s]));
  const itemStatsByOrderId = new Map();
  for (const item of allItems) {
    const oid = String(item.orderId);
    const stat = itemStatsByOrderId.get(oid);
    if (stat) {
      stat.itemCount += item.quantity;
    } else {
      itemStatsByOrderId.set(oid, { itemCount: item.quantity, firstItemName: item.name });
    }
  }

  const items = orders.map((o) => {
    const stat = itemStatsByOrderId.get(String(o._id));
    return {
      ...formatOrderSummary(o, storeById.get(String(o.vendorId)) || null),
      itemCount: stat ? stat.itemCount : 0,
      firstItemName: stat ? stat.firstItemName : null,
    };
  });

  return { items, page, limit, total };
}

async function getOrderDetails(customer, orderId) {
  if (!Types.ObjectId.isValid(orderId)) throw notFound('Order not found');
  const order = await Order.findById(orderId);
  if (!order) throw notFound('Order not found');
  if (String(order.userId) !== String(customer._id)) throw forbidden();

  const [items, store, payments] = await Promise.all([
    OrderItem.find({ orderId: order._id }),
    User.findById(order.vendorId),
    Payment.find({ orderId: order._id }),
  ]);

  return {
    ...formatOrderSummary(order, store),
    deliveryAddress: order.deliveryAddress,
    items: items.map((i) => ({
      productId: String(i.productId),
      name: i.name,
      price: i.price,
      quantity: i.quantity,
      lineTotal: i.lineTotal,
    })),
    payments: payments.map((p) => ({ gatewayRef: p.gatewayRef, amount: p.amount, status: p.status })),
  };
}

module.exports = { placeOrder, listMyOrders, getOrderDetails, formatOrderSummary };
