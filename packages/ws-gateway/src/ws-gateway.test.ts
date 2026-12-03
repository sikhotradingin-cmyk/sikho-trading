import { describe, it } from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import { createRedisService } from '@trading/shared-db';
import { WsGatewayServer } from './server.js';

describe('Stateless WebSocket Gateway (@trading/ws-gateway)', () => {
  it('WsGateway: Handles client connection, authentication, multiplexed subscription & tick fan-out', async () => {
    const redis = createRedisService();
    const port = 49152 + Math.floor(Math.random() * 5000);
    const server = new WsGatewayServer({ port, redis });
    await server.start();

    // 1. Connect client WebSocket with message listener attached upfront
    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages: any[] = [];

    client.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {}
    });

    await new Promise<void>((resolve) => {
      if (client.readyState === WebSocket.OPEN) resolve();
      else client.on('open', () => resolve());
    });

    // Verify initial handshake
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(messages.some((m) => m.type === 'CONNECTED'));

    // 2. Authenticate
    client.send(JSON.stringify({ action: 'AUTH', token: 'mock-jwt-token', userId: 'user_42' }));
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(messages.some((m) => m.type === 'AUTHENTICATED'));

    // 3. Subscribe to symbol
    client.send(JSON.stringify({ action: 'SUBSCRIBE', symbols: ['NSE_EQ:INFY'] }));
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(server.getWatchedSymbolsCount(), 1);

    // Verify Redis active subscription registered
    const activeSubs = await redis.getActiveSubscriptions();
    assert.ok(activeSubs.includes('NSE_EQ:INFY'));

    // 4. Publish tick on Redis Pub/Sub
    await redis.publishTick('NSE_EQ:INFY', {
      globalId: 'NSE_EQ:INFY',
      ltp: 1850.25,
      change: 12.0,
    });

    // Wait for 100ms micro-batch flush
    await new Promise((r) => setTimeout(r, 180));
    const tickMsg = messages.find((m) => m.type === 'QUOTE_TICK' && m.data?.globalId === 'NSE_EQ:INFY');
    assert.ok(tickMsg);
    assert.strictEqual(tickMsg.data.ltp, 1850.25);

    // 5. Unsubscribe & close
    client.send(JSON.stringify({ action: 'UNSUBSCRIBE', symbols: ['NSE_EQ:INFY'] }));
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(server.getWatchedSymbolsCount(), 0);

    client.terminate();
    await server.stop();
    await redis.close();
  });
});
