const { Types } = require('mongoose');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const storesService = require('../stores/stores.service');
const categoriesService = require('../categories/categories.service');
const { toListItem } = require('../products/products.service');
const cache = require('../../utils/cache');

/**
 * The app's home screen: categories, nearby open stores and trending products
 * from those stores. This is the most called API in the app (every app open).
 */
async function getHomeFeed({ lat, lng }) {
  const ver = await cache.getVersion('qb:v:home');
  const key = `qb:home:v${ver}:${lat}:${lng}`;

  return cache.getOrSetJson(key, 20, async () => {
    const [categories, stores] = await Promise.all([
      categoriesService.listCategories(),
      storesService.getNearbyStores({ lat, lng }),
    ]);
    const openStores = stores.filter((s) => s.isOpen);

    let trendingProducts = [];
    if (openStores.length > 0) {
      const trending = await Product.find({
        vendorId: { $in: openStores.map((s) => new Types.ObjectId(s.id)) },
        status: 'active',
      })
        .sort({ popularityScore: -1 })
        .limit(20)
        .select('name price mrp images categoryId')
        .lean();

      if (trending.length > 0) {
        const invs = await Inventory.find({ productId: { $in: trending.map((p) => p._id) } })
          .select('productId stock')
          .lean();
        const invByProductId = new Map(invs.map((inv) => [String(inv.productId), inv]));
        trendingProducts = trending.map((p) => toListItem(p, invByProductId.get(String(p._id))));
      }
    }

    return {
      categories,
      stores: openStores.slice(0, 10),
      trendingProducts,
    };
  });
}

module.exports = { getHomeFeed };
