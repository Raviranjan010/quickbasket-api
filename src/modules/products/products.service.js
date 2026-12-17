const { Types } = require('mongoose');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const cache = require('../../utils/cache');
const { badRequest, notFound } = require('../../utils/http-error');

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toListItem(p, inv) {
  return {
    id: String(p._id),
    name: p.name,
    price: p.price,
    mrp: p.mrp,
    image: (p.images && p.images[0]) || null,
    categoryId: String(p.categoryId),
    stock: inv ? inv.stock : 0,
    inStock: !!inv && inv.stock > 0,
  };
}

/**
 * Products of one store, optionally filtered by category and searched by name.
 * Query: categoryId, q, sort (popular | price_asc | price_desc), page, limit
 */
async function listStoreProducts(storeId, query) {
  if (!Types.ObjectId.isValid(storeId)) throw notFound('Store not found');
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));

  const filter = { vendorId: new Types.ObjectId(storeId), status: 'active' };
  if (query.categoryId) {
    if (!Types.ObjectId.isValid(query.categoryId)) throw badRequest('Invalid categoryId');
    filter.categoryId = new Types.ObjectId(query.categoryId);
  }
  if (typeof query.q === 'string' && query.q.trim()) {
    filter.name = { $regex: escapeRegex(query.q.trim()), $options: 'i' };
  }

  let sort = { popularityScore: -1 };
  let sortKey = 'popular';
  if (query.sort === 'price_asc') {
    sort = { price: 1 };
    sortKey = 'price_asc';
  }
  if (query.sort === 'price_desc') {
    sort = { price: -1 };
    sortKey = 'price_desc';
  }

  const qNorm = typeof query.q === 'string' ? query.q.trim() : '';
  const storeVer = await cache.getVersion(`qb:v:store:${storeId}`);
  const cacheKey = `qb:store_products:${storeId}:v${storeVer}:cat=${query.categoryId || ''}:q=${qNorm}:sort=${sortKey}:p=${page}:l=${limit}`;

  return cache.getOrSetJson(cacheKey, 30, async () => {
    const [pageItems, total] = await Promise.all([
      Product.find(filter)
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .select('name price mrp images categoryId')
        .lean(),
      Product.countDocuments(filter),
    ]);

    let items = [];
    if (pageItems.length > 0) {
      const invs = await Inventory.find({ productId: { $in: pageItems.map((p) => p._id) } })
        .select('productId stock')
        .lean();
      const invByProductId = new Map(invs.map((inv) => [String(inv.productId), inv]));
      items = pageItems.map((p) => toListItem(p, invByProductId.get(String(p._id))));
    }

    return { items, page, limit, total };
  });
}

async function getProductDetails(productId) {
  if (!Types.ObjectId.isValid(productId)) throw notFound('Product not found');
  const product = await Product.findById(productId)
    .populate('vendorId', 'storeName storeAddress isOpen rating ratingCount')
    .populate('categoryId', 'name')
    .lean();
  if (!product || product.status !== 'active') throw notFound('Product not found');

  const inv = await Inventory.findOne({ productId: product._id }).select('stock').lean();
  const vendor = product.vendorId;
  const category = product.categoryId;

  return {
    id: String(product._id),
    name: product.name,
    description: product.description,
    price: product.price,
    mrp: product.mrp,
    images: product.images,
    attributes: product.attributes,
    category: { id: String(category._id), name: category.name },
    store: {
      id: String(vendor._id),
      name: vendor.storeName,
      address: vendor.storeAddress,
      isOpen: vendor.isOpen,
      rating: vendor.rating,
      ratingCount: vendor.ratingCount,
    },
    stock: inv ? inv.stock : 0,
    inStock: !!inv && inv.stock > 0,
  };
}

module.exports = { listStoreProducts, getProductDetails, toListItem };
