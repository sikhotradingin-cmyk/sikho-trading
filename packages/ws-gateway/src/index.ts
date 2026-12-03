export * from './server.js';

import { createRedisService } from '@trading/shared-db';
import { WsGatewayServer } from './server.js';

async function bootstrap() {
  const port = parseInt(process.env.WS_GATEWAY_PORT || '4001', 10);
  const redis = createRedisService(process.env.REDIS_URL);

  const server = new WsGatewayServer({
    port,
    redis,
    jwtSecret: process.env.JWT_SECRET,
  });

  await server.start();
  console.log(`[WsGateway] Scalable WebSocket Gateway listening on port ${port}`);
}

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
  bootstrap().catch((err) => {
    console.error('[WsGateway Fatal Error]', err);
    process.exit(1);
  });
}
