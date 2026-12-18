require('dotenv').config();

const DEFAULT_JWT_SECRETS = new Set(['quickbasket-secret', 'change-me-local-dev']);
const DEFAULT_WEBHOOK_SECRETS = new Set(['whsec_local_dev']);

if (process.env.NODE_ENV === 'production') {
  const jwtSecret = process.env.JWT_SECRET;
  const webhookSecret = process.env.GATEWAY_WEBHOOK_SECRET;
  if (!jwtSecret || DEFAULT_JWT_SECRETS.has(jwtSecret)) {
    console.error('FATAL: JWT_SECRET must be set to a strong non-default value in production');
    process.exit(1);
  }
  if (!webhookSecret || DEFAULT_WEBHOOK_SECRETS.has(webhookSecret)) {
    console.error('FATAL: GATEWAY_WEBHOOK_SECRET must be set to a strong non-default value in production');
    process.exit(1);
  }
}

module.exports = {
  port: Number(process.env.PORT || 4000),
  mongoUri:
    process.env.MONGO_URI ||
    'mongodb://localhost:27017/quickbasket?replicaSet=rs0&directConnection=true',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'quickbasket-secret',
  jwtExpiresIn: '7d',
  gatewayWebhookSecret: process.env.GATEWAY_WEBHOOK_SECRET || 'whsec_local_dev',
  deliveryRadiusKm: Number(process.env.DELIVERY_RADIUS_KM || 8),
  authRateLimitMax: Number(process.env.AUTH_RATE_LIMIT_MAX || 10),
  authRateLimitWindowMs: Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
  vendorCommissionRate: 0.1,
  cashbackRate: 0.05,
};
