export * from './worker.js';

import { createRedisService, createMongoService } from '@trading/shared-db';
import { FeedWorker } from './worker.js';

async function bootstrap() {
  const redis = createRedisService(process.env.REDIS_URL);
  const mongo = createMongoService(process.env.MONGODB_URI);

  const defaultSymbols = [
    'NSE_INDEX:NIFTY 50',
    'NSE_INDEX:NIFTY BANK',
    'BSE_INDEX:SENSEX',
    'NSE_EQ:RELIANCE',
    'NSE_EQ:TCS',
    'NSE_EQ:HDFCBANK',
    'NSE_EQ:INFY',
  ];

  const worker = new FeedWorker({
    redis,
    mongo,
    defaultSymbols,
  });

  await worker.start();
  console.log('[FeedWorker] Ingestion service started successfully.');
}

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  bootstrap().catch((err) => {
    console.error('[FeedWorker Fatal Error]', err);
    process.exit(1);
  });
}
