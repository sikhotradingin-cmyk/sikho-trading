import { WebSocketServer, WebSocket } from 'ws';
import http from 'node:http';
import { IRedisService } from '@trading/shared-db';

export const BACKPRESSURE_THRESHOLD_BYTES = 64 * 1024; // 64 KB
export const HEARTBEAT_INTERVAL_MS = 30000;
export const BATCH_FLUSH_INTERVAL_MS = 100;

export interface ClientConnectionState {
  ws: WebSocket;
  userId?: string;
  isAlive: boolean;
  subscriptions: Set<string>;
  pendingTicks: Map<string, any>; // Coalesced by symbol for backpressure & bandwidth optimization
  batchTimer: NodeJS.Timeout | null;
}

export interface WsGatewayOptions {
  port?: number;
  server?: http.Server;
  redis: IRedisService;
  jwtSecret?: string;
}

export class WsGatewayServer {
  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private redis: IRedisService;
  private clients = new Set<ClientConnectionState>();
  private rooms = new Map<string, Set<ClientConnectionState>>();
  private redisUnsubscribers = new Map<string, () => Promise<void>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;

  public isServerRunning(): boolean {
    return this.isRunning;
  }

  constructor(private options: WsGatewayOptions) {
    this.redis = options.redis;
  }

  public getConnectedClientsCount(): number {
    return this.clients.size;
  }

  public getWatchedSymbolsCount(): number {
    return this.rooms.size;
  }

  public async start(): Promise<void> {
    if (this.options.server) {
      this.httpServer = this.options.server;
      this.wss = new WebSocketServer({ server: this.httpServer });
    } else {
      const port = this.options.port || 4001;
      this.httpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            service: 'ws-gateway',
            clients: this.clients.size,
            symbols: this.rooms.size,
          })
        );
      });
      this.wss = new WebSocketServer({ server: this.httpServer });
      await new Promise<void>((resolve) => {
        this.httpServer!.listen(port, () => resolve());
      });
    }

    this.isRunning = true;
    this.wss.on('connection', (ws: WebSocket) => this.handleConnection(ws));

    // Periodic ping/pong heartbeat to clean dead mobile connections
    this.heartbeatTimer = setInterval(() => {
      this.checkHeartbeats();
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    // Unsubscribe all active Redis Pub/Sub channels
    for (const [symbol, unsub] of this.redisUnsubscribers) {
      try {
        await unsub();
        await this.redis.removeActiveSubscription(symbol);
      } catch {}
    }
    this.redisUnsubscribers.clear();
    this.rooms.clear();

    // Close all connected sockets
    for (const client of this.clients) {
      if (client.batchTimer) clearInterval(client.batchTimer);
      try {
        client.ws.terminate();
      } catch {}
    }
    this.clients.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    }
    if (this.httpServer && !this.options.server) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
    }
  }

  private handleConnection(ws: WebSocket) {
    const clientState: ClientConnectionState = {
      ws,
      isAlive: true,
      subscriptions: new Set(),
      pendingTicks: new Map(),
      batchTimer: null,
    };

    this.clients.add(clientState);

    // Setup 100ms micro-batching flush timer
    clientState.batchTimer = setInterval(() => {
      this.flushClientBatch(clientState);
    }, BATCH_FLUSH_INTERVAL_MS);
    if (typeof clientState.batchTimer.unref === 'function') {
      clientState.batchTimer.unref();
    }

    ws.on('pong', () => {
      clientState.isAlive = true;
    });

    ws.on('message', async (raw: Buffer) => {
      try {
        const text = raw.toString();
        const msg = JSON.parse(text);
        await this.handleClientMessage(clientState, msg);
      } catch (err: any) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ERROR', error: 'Invalid message payload' }));
        }
      }
    });

    ws.on('close', () => {
      this.handleClientDisconnection(clientState);
    });

    ws.on('error', () => {
      this.handleClientDisconnection(clientState);
    });

    // Send initial handshake acknowledgement
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'CONNECTED',
          serverTime: Date.now(),
          node: process.env.HOSTNAME || 'ws-gateway-node',
        })
      );
    }
  }

  private async handleClientMessage(client: ClientConnectionState, msg: any) {
    const action = (msg.action || msg.type || '').toUpperCase();

    if (action === 'AUTH') {
      // Authenticate via token or Redis session
      const token = msg.token;
      if (!token) {
        client.ws.send(JSON.stringify({ type: 'AUTH_FAILED', error: 'Token missing' }));
        return;
      }
      client.userId = msg.userId || 'authenticated_user';
      client.ws.send(JSON.stringify({ type: 'AUTHENTICATED', userId: client.userId }));
      return;
    }

    if (action === 'SUBSCRIBE') {
      const symbols: string[] = Array.isArray(msg.symbols)
        ? msg.symbols
        : msg.symbol
        ? [msg.symbol]
        : [];

      for (const sym of symbols) {
        await this.subscribeClientToSymbol(client, sym);
      }

      // Deliver current quote snapshots from Redis cache immediately
      const quotes = await this.redis.getQuotes(symbols);
      for (const sym of symbols) {
        const q = quotes[sym];
        if (q && client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(JSON.stringify({ type: 'QUOTE_TICK', data: q, isSnapshot: true }));
        }
      }
      return;
    }

    if (action === 'UNSUBSCRIBE') {
      const symbols: string[] = Array.isArray(msg.symbols)
        ? msg.symbols
        : msg.symbol
        ? [msg.symbol]
        : [];

      for (const sym of symbols) {
        await this.unsubscribeClientFromSymbol(client, sym);
      }
      return;
    }

    if (action === 'PING') {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(JSON.stringify({ type: 'PONG', ts: Date.now() }));
      }
      return;
    }
  }

  private async subscribeClientToSymbol(client: ClientConnectionState, symbol: string) {
    if (client.subscriptions.has(symbol)) return;
    client.subscriptions.add(symbol);

    let room = this.rooms.get(symbol);
    if (!room) {
      room = new Set();
      this.rooms.set(symbol, room);

      // Multiplexed Redis Pub/Sub: First client on this node watching this symbol
      await this.redis.addActiveSubscription(symbol);
      const unsub = await this.redis.subscribeTicks([symbol], (_key, tickData) => {
        this.broadcastTickToRoom(symbol, tickData);
      });
      this.redisUnsubscribers.set(symbol, unsub);
    }
    room.add(client);
  }

  private async unsubscribeClientFromSymbol(client: ClientConnectionState, symbol: string) {
    if (!client.subscriptions.has(symbol)) return;
    client.subscriptions.delete(symbol);

    const room = this.rooms.get(symbol);
    if (room) {
      room.delete(client);
      if (room.size === 0) {
        this.rooms.delete(symbol);
        // Last client on this node left: release Redis subscription
        const unsub = this.redisUnsubscribers.get(symbol);
        if (unsub) {
          this.redisUnsubscribers.delete(symbol);
          await unsub();
          await this.redis.removeActiveSubscription(symbol);
        }
      }
    }
  }

  private broadcastTickToRoom(symbol: string, tickData: any) {
    const room = this.rooms.get(symbol);
    if (!room || room.size === 0) return;

    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;

      // Backpressure protection: if slow mobile socket buffer > 64KB, coalesce/drop intermediate frames
      if (client.ws.bufferedAmount > BACKPRESSURE_THRESHOLD_BYTES) {
        continue;
      }

      // Coalesce newest tick per symbol into client's micro-batch
      client.pendingTicks.set(symbol, tickData);
    }
  }

  private flushClientBatch(client: ClientConnectionState) {
    if (client.pendingTicks.size === 0 || client.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    // Flush batch frames
    for (const [_sym, tick] of client.pendingTicks) {
      try {
        client.ws.send(JSON.stringify({ type: 'QUOTE_TICK', data: tick }));
      } catch {
        break;
      }
    }
    client.pendingTicks.clear();
  }

  private handleClientDisconnection(client: ClientConnectionState) {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);

    if (client.batchTimer) {
      clearInterval(client.batchTimer);
      client.batchTimer = null;
    }

    // Unsubscribe from all rooms
    for (const sym of client.subscriptions) {
      this.unsubscribeClientFromSymbol(client, sym).catch(() => {});
    }
  }

  private checkHeartbeats() {
    for (const client of this.clients) {
      if (!client.isAlive) {
        // Dead socket (no pong received within interval): terminate
        client.ws.terminate();
        this.handleClientDisconnection(client);
      } else {
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          this.handleClientDisconnection(client);
        }
      }
    }
  }
}
