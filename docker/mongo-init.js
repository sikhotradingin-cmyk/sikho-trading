// docker/mongo-init.js
// MongoDB 7.0 Index Setup for High-Volume Document Storage & Telemetry

const db = db.getSiblingDB('sikho_trading');

// 1. Chart Drawings (compound unique index)
db.chart_drawings.createIndex({ userId: 1, symbol: 1 }, { unique: true });

// 2. Watchlists (unique index per user)
db.watchlists.createIndex({ userId: 1 }, { unique: true });

// 3. Price Alerts (index for fast tick-alert matching)
db.price_alerts.createIndex({ status: 1, symbol: 1 });

// 4. Historical Candles Archive (compound unique index per symbol, timeframe, and date bucket)
db.historical_candles_archive.createIndex({ symbol: 1, timeframe: 1, dateBucket: 1 }, { unique: true });

// 5. Audit & Telemetry Logs with 90-Day Automatic TTL Expiry
db.audit_and_activity_logs.createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });

print('[MongoDB Init] Sikho Trading collections and performance indexes created successfully.');
