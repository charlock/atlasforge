import { loadConfig } from './config.mjs';
import { PgStore } from './store.mjs';

const config = loadConfig();
if (!config.databaseUrl) {
  console.error('DATABASE_URL is not set; nothing to migrate. Set it to the PostGIS connection string and retry.');
  process.exit(1);
}
const store = new PgStore(config.databaseUrl);
await store.init({ autoMigrate: true });
console.log('Migrations applied (already-applied files are skipped).');
await store.close();
