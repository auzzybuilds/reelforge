/** Pick and initialise a job store from explicit options or the environment. */

import type { JobStore, StoreOptions } from './store.js';
import { isPostgresUrl } from './store.js';
import { SqliteJobStore } from './sqlite-store.js';
import { PostgresJobStore } from './postgres-store.js';
import { StoreError } from '../errors.js';

export const DEFAULT_DB_PATH = '.reelforge/reelforge.db';
export const DEFAULT_OUTPUT_DIR = '.reelforge/out';

export interface CreateStoreInput extends StoreOptions {
  /** SQLite path used when neither `sqlitePath` nor `databaseUrl` is given. */
  readonly defaultSqlitePath?: string;
}

/** Create the store selected by `databaseUrl` (Postgres) or `sqlitePath` (SQLite, the default) and initialise it. */
export async function createJobStore(input: CreateStoreInput = {}): Promise<JobStore> {
  const databaseUrl = input.databaseUrl;
  if (databaseUrl !== undefined && databaseUrl.length > 0) {
    if (!isPostgresUrl(databaseUrl)) {
      throw new StoreError('databaseUrl must start with postgres:// or postgresql://');
    }
    const store = new PostgresJobStore({ connectionString: databaseUrl });
    await store.init();
    return store;
  }
  const sqlitePath = input.sqlitePath ?? input.defaultSqlitePath ?? DEFAULT_DB_PATH;
  const store = new SqliteJobStore({ path: sqlitePath });
  await store.init();
  return store;
}
