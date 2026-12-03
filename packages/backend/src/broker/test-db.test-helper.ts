import { EmulatedPostgresDatabase, type IDatabase } from '../db/database.js';

/**
 * Isolated in-memory Postgres for broker tests.
 *
 * Always a fresh emulated database: never the production connection, never a shared instance.
 * Migrations are applied by `EmulatedPostgresDatabase.initSchema()`, so migration 013 (and every
 * earlier one) is exercised by these tests too.
 */
export async function createTestDatabase(): Promise<IDatabase> {
  const db = new EmulatedPostgresDatabase();
  // Touch a table so any migration error surfaces here rather than deep inside a query helper.
  await db.query('SELECT 1');
  return db;
}
