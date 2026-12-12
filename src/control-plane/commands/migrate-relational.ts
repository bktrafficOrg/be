import { existsSync } from 'node:fs';
import { parseApplicationConfig } from '../../config/application.config.js';
import {
  inventoryLegacy,
  rollbackRelational,
} from '../../storage/relational-migration.js';
import { PostgresStorage } from '../../storage/postgres-storage.js';

if (existsSync('.env')) process.loadEnvFile();
if (!process.env.POSTGRES_URL) throw new Error('Set POSTGRES_URL explicitly.');
const mode = process.argv[2];
if (mode !== undefined && mode !== 'inventory' && mode !== 'rollback')
  throw new Error(
    'Expected inventory, rollback, or no argument for the forward migration.',
  );

const storage = new PostgresStorage(
  parseApplicationConfig(process.env).postgres,
);
try {
  if (mode === 'inventory') {
    const inventory = await storage.transaction(inventoryLegacy);
    console.log(JSON.stringify(inventory, null, 2));
  } else if (mode === 'rollback') {
    await storage.transaction(rollbackRelational, false);
    console.log('PostgreSQL schema restored to version 6.');
  } else {
    await storage.initialize();
    console.log('PostgreSQL relational schema version 8 is ready.');
  }
} finally {
  await storage.close();
}
