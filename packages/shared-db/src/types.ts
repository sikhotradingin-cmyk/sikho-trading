export interface QuoteHash {
  ltp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  change: number;
  changePct: number;
  volume: number;
  oi: number;
  ts: number;
}

export interface FormingCandleState {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  startEpochSec: number;
  lastTickEpochMs: number;
}

export interface ChartDrawingDoc {
  userId: string;
  symbol: string;
  timeframe?: string;
  drawings: any[];
  updatedAt: number;
}

export interface WatchlistDoc {
  userId: string;
  lists: Array<{
    id: string;
    name: string;
    symbols: string[];
  }>;
  updatedAt: number;
}

export interface PriceAlertDoc {
  id: string;
  userId: string;
  symbol: string;
  condition: 'ABOVE' | 'BELOW';
  targetPrice: number;
  status: 'ACTIVE' | 'TRIGGERED' | 'CANCELLED';
  createdAt: number;
  triggeredAt?: number;
}

export interface HistoricalCandleArchiveDoc {
  symbol: string;
  timeframe: string;
  dateBucket: string;
  bars: Array<{
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
  updatedAt: number;
}

export interface AuditLogDoc {
  id?: string;
  userId?: string;
  action: string;
  details: any;
  ip?: string;
  createdAt: number;
}

export interface UserDirectoryRecord {
  userId: string;
  email?: string;
  name?: string;
  googleSub?: string;
  avatarUrl?: string;
  authProvider?: string;
  platformSource: 'android' | 'web';
  lastLoginAt: number;
  createdAt: number;
}

export interface WebCourseRecord {
  id: string;
  title: string;
  slug: string;
  description: string;
  modules: any[];
  isPublished: boolean;
  createdAt: number;
}

export interface WebArticleRecord {
  id: string;
  title: string;
  slug: string;
  category: string;
  content: string;
  readTimeMinutes: number;
  isPublished: boolean;
  createdAt: number;
}

export interface ReferralRecord {
  id: string;
  referrerUserId: string;
  referredUserId: string;
  referralCode: string;
  status: 'PENDING' | 'QUALIFIED' | 'REWARDED';
  rewardGranted: boolean;
  createdAt: number;
}

export interface AppConfigRecord {
  key: string;
  value: any;
  updatedAt: number;
}

export interface LifetimeStatsRollup {
  userId: string;
  totalCompletedTrades: number;
  winningTrades: number;
  losingTrades: number;
  lifetimeGrossPnlPaise: bigint | number;
  lifetimeChargesPaise: bigint | number;
  lifetimeNetPnlPaise: bigint | number;
  updatedAt: number;
}

export interface ServiceHealthStatus {
  status: 'UP' | 'DOWN' | 'DEGRADED';
  latencyMs?: number;
  error?: string;
  details?: Record<string, any>;
}

export interface MultiDatabaseHealthReport {
  status: 'UP' | 'DEGRADED' | 'DOWN';
  timestamp: string;
  services: {
    redis: ServiceHealthStatus;
    postgres: ServiceHealthStatus;
    mongodb: ServiceHealthStatus;
    mysql: ServiceHealthStatus;
  };
}
