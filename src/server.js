const mongoose = require('mongoose');
const config = require('./config');
const { connectDb } = require('./config/db');
const { redisClient } = require('./config/redis');
const { orderJobsQueue } = require('./queues/order-jobs.queue');
const app = require('./app');

async function main() {
  await connectDb();
  orderJobsQueue.start();

  const server = app.listen(config.port, () => {
    console.log(`QuickBasket API listening on http://localhost:${config.port}`);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await Promise.allSettled([orderJobsQueue.stop(), redisClient.close()]);
      await mongoose.disconnect();
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});
