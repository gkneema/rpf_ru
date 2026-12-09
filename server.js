const config = require('./src/config/env');
const { createApp } = require('./src/app');
const { closePool } = require('./src/config/db');

const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`Grant M&E System listening on port ${config.port} (${config.nodeEnv})`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down gracefully...`);
  if (app.locals?.sessionStore) {
    app.locals.sessionStore.stopCleanup();
  }
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
