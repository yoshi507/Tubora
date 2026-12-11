/**
 * Storage abstraction for Tubora's library.
 *
 * Honesty notes (which path is actually active):
 * - Neither `@capacitor-community/sqlite` nor `better-sqlite3` is a dependency
 *   of this project today, and neither is present in node_modules.
 * - `SqliteStore` is therefore a *ready* adapter, not a live one: it only
 *   becomes active if (a) the Capacitor SQLite plugin is installed and its
 *   dynamic import succeeds at runtime, or (b) an Electron preload bridge
 *   (`window.tuboraBridge.sqlite`) is provided by the Electron main process
 *   (where better-sqlite3 would live — a native Node module cannot be
 *   imported from the renderer).
 * - Until one of those exists, `createStore()` falls back to localStorage
 *   (web / Capacitor WebView) and finally to in-memory storage. The active
 *   backend is always visible via `store.kind`.
 */

export type StoreKind = 'memory' | 'localStorage' | 'sqlite-capacitor' | 'sqlite-electron';

export interface KeyValueStore {
  readonly kind: StoreKind;
  getValue<T>(key: string): Promise<T | null>;
  setValue(key: string, value: unknown): Promise<void>;
  deleteValue(key: string): Promise<void>;
  /** Keys in the key/value space, optionally filtered by prefix. */
  keys(prefix?: string): Promise<string[]>;
}

export interface TableStore {
  readonly kind: StoreKind;
  putRecord(table: string, id: string, record: unknown): Promise<void>;
  getRecord<T>(table: string, id: string): Promise<T | null>;
  allRecords<T>(table: string): Promise<T[]>;
  deleteRecord(table: string, id: string): Promise<void>;
  clearTable(table: string): Promise<void>;
  clearAll(): Promise<void>;
}

export interface LibraryStore extends KeyValueStore, TableStore {
  close?(): Promise<void>;
}

function clone<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

/** In-memory store. Used by tests and as the last-resort fallback. */
export class MemoryStore implements LibraryStore {
  readonly kind = 'memory' as const;
  private kv = new Map<string, unknown>();
  private tables = new Map<string, Map<string, unknown>>();

  async getValue<T>(key: string): Promise<T | null> {
    return this.kv.has(key) ? clone(this.kv.get(key) as T) : null;
  }
  async setValue(key: string, value: unknown): Promise<void> {
    this.kv.set(key, clone(value));
  }
  async deleteValue(key: string): Promise<void> {
    this.kv.delete(key);
  }
  async keys(prefix = ''): Promise<string[]> {
    return [...this.kv.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async putRecord(table: string, id: string, record: unknown): Promise<void> {
    let t = this.tables.get(table);
    if (!t) { t = new Map(); this.tables.set(table, t); }
    t.set(id, clone(record));
  }
  async getRecord<T>(table: string, id: string): Promise<T | null> {
    const v = this.tables.get(table)?.get(id);
    return v === undefined ? null : clone(v as T);
  }
  async allRecords<T>(table: string): Promise<T[]> {
    const t = this.tables.get(table);
    return t ? [...t.values()].map((v) => clone(v as T)) : [];
  }
  async deleteRecord(table: string, id: string): Promise<void> {
    this.tables.get(table)?.delete(id);
  }
  async clearTable(table: string): Promise<void> {
    this.tables.delete(table);
  }
  async clearAll(): Promise<void> {
    this.tables.clear();
    this.kv.clear();
  }
}

/** Minimal structural subset of the Web Storage API (injectable for tests). */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export function resolveLocalStorage(): StorageLike | null {
  try {
    const ls = (globalThis as { localStorage?: StorageLike }).localStorage;
    if (!ls) return null;
    const probe = '__tubora_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    return ls;
  } catch {
    return null;
  }
}

/**
 * localStorage-backed store: the web / Capacitor-WebView fallback.
 * Values are JSON. Note the ~5MB WebView quota — fine for subscriptions,
 * playlists and history metadata, not for media.
 */
export class LocalStorageStore implements LibraryStore {
  readonly kind = 'localStorage' as const;
  private storage: StorageLike;
  private prefix: string;

  constructor(storage?: StorageLike, prefix = 'tubora:') {
    const resolved = storage ?? resolveLocalStorage();
    if (!resolved) throw new Error('localStorage is not available in this environment');
    this.storage = resolved;
    this.prefix = prefix;
  }

  private kvKey(key: string): string { return `${this.prefix}kv:${key}`; }
  private recKey(table: string, id: string): string {
    return `${this.prefix}rec:${encodeURIComponent(table)}:${encodeURIComponent(id)}`;
  }
  private recPrefix(table: string): string {
    return `${this.prefix}rec:${encodeURIComponent(table)}:`;
  }
  private allKeys(): string[] {
    const out: string[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const k = this.storage.key(i);
      if (k) out.push(k);
    }
    return out;
  }
  private read<T>(rawKey: string): T | null {
    const raw = this.storage.getItem(rawKey);
    if (raw === null) return null;
    try { return JSON.parse(raw) as T; } catch { return null; }
  }

  async getValue<T>(key: string): Promise<T | null> {
    return this.read<T>(this.kvKey(key));
  }
  async setValue(key: string, value: unknown): Promise<void> {
    this.storage.setItem(this.kvKey(key), JSON.stringify(value));
  }
  async deleteValue(key: string): Promise<void> {
    this.storage.removeItem(this.kvKey(key));
  }
  async keys(prefix = ''): Promise<string[]> {
    const base = `${this.prefix}kv:`;
    return this.allKeys()
      .filter((k) => k.startsWith(base))
      .map((k) => k.slice(base.length))
      .filter((k) => k.startsWith(prefix))
      .sort();
  }
  async putRecord(table: string, id: string, record: unknown): Promise<void> {
    this.storage.setItem(this.recKey(table, id), JSON.stringify(record));
  }
  async getRecord<T>(table: string, id: string): Promise<T | null> {
    return this.read<T>(this.recKey(table, id));
  }
  async allRecords<T>(table: string): Promise<T[]> {
    const p = this.recPrefix(table);
    const out: T[] = [];
    for (const k of this.allKeys().filter((x) => x.startsWith(p)).sort()) {
      const v = this.read<T>(k);
      if (v !== null) out.push(v);
    }
    return out;
  }
  async deleteRecord(table: string, id: string): Promise<void> {
    this.storage.removeItem(this.recKey(table, id));
  }
  async clearTable(table: string): Promise<void> {
    const p = this.recPrefix(table);
    for (const k of this.allKeys().filter((x) => x.startsWith(p))) {
      this.storage.removeItem(k);
    }
  }
  async clearAll(): Promise<void> {
    for (const k of this.allKeys().filter((x) => x.startsWith(this.prefix))) {
      this.storage.removeItem(k);
    }
  }
}

/* ------------------------------------------------------------------ */
/* SQLite schema + migrations                                          */
/* ------------------------------------------------------------------ */

/**
 * The SQLite layout is deliberately generic (kv + JSON records) so it maps
 * 1:1 onto the LibraryStore interface and onto the memory/localStorage
 * backends. Domain tables can be added by a future migration if query
 * patterns ever need real columns/indexes beyond `records.table_name`.
 */
export const SCHEMA_SQL = {
  meta: `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  kv: `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  records: `CREATE TABLE IF NOT EXISTS records (
    table_name TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (table_name, id)
  )`,
  recordsTableIndex:
    `CREATE INDEX IF NOT EXISTS idx_records_table ON records (table_name)`,
  recordsUpdatedAt:
    `ALTER TABLE records ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0`,
} as const;

export interface Migration {
  version: number;
  name: string;
  statements: string[];
}

/** Versioned migrations, applied in ascending order by SqliteStore.init(). */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'kv-and-records',
    statements: [SCHEMA_SQL.meta, SCHEMA_SQL.kv, SCHEMA_SQL.records],
  },
  {
    version: 2,
    name: 'records-index-and-updated-at',
    statements: [SCHEMA_SQL.recordsTableIndex, SCHEMA_SQL.recordsUpdatedAt],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Minimal SQL executor the SqliteStore needs from any SQLite binding. */
export interface SqlExecutor {
  execute(sql: string, params?: unknown[]): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  close?(): Promise<void>;
}

export class SqliteStore implements LibraryStore {
  readonly kind: StoreKind;
  private executor: SqlExecutor;
  private now: () => number;
  private ready: Promise<void> | null = null;

  constructor(executor: SqlExecutor, kind: 'sqlite-capacitor' | 'sqlite-electron', now: () => number = Date.now) {
    this.executor = executor;
    this.kind = kind;
    this.now = now;
  }

  /** Apply pending migrations. Safe to call repeatedly; runs once. */
  init(): Promise<void> {
    if (!this.ready) this.ready = this.migrate();
    return this.ready;
  }

  private async migrate(): Promise<void> {
    await this.executor.execute(SCHEMA_SQL.meta);
    const rows = await this.executor.query(
      `SELECT value FROM meta WHERE key = ?`, ['schema_version'],
    );
    let current = rows.length ? Number(rows[0].value) || 0 : 0;
    for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
      if (migration.version <= current) continue;
      for (const statement of migration.statements) {
        await this.executor.execute(statement);
      }
      await this.executor.execute(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ['schema_version', String(migration.version)],
      );
      current = migration.version;
    }
  }

  async getValue<T>(key: string): Promise<T | null> {
    await this.init();
    const rows = await this.executor.query(`SELECT value FROM kv WHERE key = ?`, [key]);
    if (!rows.length) return null;
    try { return JSON.parse(String(rows[0].value)) as T; } catch { return null; }
  }
  async setValue(key: string, value: unknown): Promise<void> {
    await this.init();
    await this.executor.execute(
      `INSERT INTO kv (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, JSON.stringify(value)],
    );
  }
  async deleteValue(key: string): Promise<void> {
    await this.init();
    await this.executor.execute(`DELETE FROM kv WHERE key = ?`, [key]);
  }
  async keys(prefix = ''): Promise<string[]> {
    await this.init();
    const rows = prefix
      ? await this.executor.query(
          `SELECT key FROM kv WHERE key LIKE ? ORDER BY key`, [`${prefix}%`])
      : await this.executor.query(`SELECT key FROM kv ORDER BY key`);
    return rows.map((r) => String(r.key));
  }
  async putRecord(table: string, id: string, record: unknown): Promise<void> {
    await this.init();
    await this.executor.execute(
      `INSERT INTO records (table_name, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(table_name, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      [table, id, JSON.stringify(record), this.now()],
    );
  }
  async getRecord<T>(table: string, id: string): Promise<T | null> {
    await this.init();
    const rows = await this.executor.query(
      `SELECT data FROM records WHERE table_name = ? AND id = ?`, [table, id]);
    if (!rows.length) return null;
    try { return JSON.parse(String(rows[0].data)) as T; } catch { return null; }
  }
  async allRecords<T>(table: string): Promise<T[]> {
    await this.init();
    const rows = await this.executor.query(
      `SELECT data FROM records WHERE table_name = ? ORDER BY id`, [table]);
    const out: T[] = [];
    for (const row of rows) {
      try { out.push(JSON.parse(String(row.data)) as T); } catch { /* skip corrupt row */ }
    }
    return out;
  }
  async deleteRecord(table: string, id: string): Promise<void> {
    await this.init();
    await this.executor.execute(
      `DELETE FROM records WHERE table_name = ? AND id = ?`, [table, id]);
  }
  async clearTable(table: string): Promise<void> {
    await this.init();
    await this.executor.execute(`DELETE FROM records WHERE table_name = ?`, [table]);
  }
  async clearAll(): Promise<void> {
    await this.init();
    await this.executor.execute(`DELETE FROM records`);
    await this.executor.execute(`DELETE FROM kv`);
  }
  async close(): Promise<void> {
    await this.executor.close?.();
  }
}

/* ------------------------------------------------------------------ */
/* Runtime detection: Electron bridge, then Capacitor plugin           */
/* ------------------------------------------------------------------ */

/**
 * Shape the Electron preload script is expected to expose. The main process
 * owns better-sqlite3 and answers these IPC calls; the renderer never
 * imports the native module itself. This bridge does not exist yet — when
 * it is added, this adapter starts working with no library changes.
 */
export interface TuboraSqliteBridge {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface TuboraBridge {
  sqlite?: TuboraSqliteBridge;
}

export function getElectronSqliteBridge(): TuboraSqliteBridge | null {
  const bridge = (globalThis as { tuboraBridge?: TuboraBridge }).tuboraBridge;
  const sqlite = bridge?.sqlite;
  if (sqlite && typeof sqlite.execute === 'function' && typeof sqlite.query === 'function') {
    return sqlite;
  }
  return null;
}

export async function tryCreateElectronSqliteStore(
  now: () => number = Date.now,
): Promise<SqliteStore | null> {
  const bridge = getElectronSqliteBridge();
  if (!bridge) return null;
  const executor: SqlExecutor = {
    execute: async (sql, params) => { await bridge.execute(sql, params); },
    query: async (sql, params) => {
      const rows = await bridge.query(sql, params);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
  };
  const store = new SqliteStore(executor, 'sqlite-electron', now);
  await store.init();
  return store;
}

/**
 * Try the Capacitor SQLite plugin. The plugin is NOT a project dependency,
 * so this uses a variable specifier + @vite-ignore: bundlers leave it alone
 * and the import simply fails (caught) until the plugin is installed and
 * synced into the native project. Untested against a real device build.
 */
export async function tryCreateCapacitorSqliteStore(
  now: () => number = Date.now,
): Promise<SqliteStore | null> {
  try {
    const specifier = '@capacitor-community/sqlite';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: any = await import(/* @vite-ignore */ specifier);
    const plugin = mod?.CapacitorSQLite ?? mod?.default;
    if (!plugin || typeof plugin.createConnection !== 'function') return null;
    const connection = await plugin.createConnection({
      database: 'tubora',
      version: LATEST_SCHEMA_VERSION,
      encrypted: false,
      mode: 'no-encryption',
      readonly: false,
    });
    await connection.open();
    const executor: SqlExecutor = {
      execute: async (sql, params) => {
        if (params && params.length) {
          await connection.run({ statement: sql, values: params });
        } else {
          await connection.execute({ statements: sql });
        }
      },
      query: async (sql, params) => {
        const result = await connection.query({ statement: sql, values: params ?? [] });
        return Array.isArray(result?.values) ? result.values : [];
      },
      close: async () => { await connection.close?.(); },
    };
    const store = new SqliteStore(executor, 'sqlite-capacitor', now);
    await store.init();
    return store;
  } catch {
    return null;
  }
}

export interface CreateStoreOptions {
  now?: () => number;
  /** Skip SQLite detection (e.g. in tests or a pure-web build). */
  skipSqlite?: boolean;
  /** Force in-memory storage. */
  forceMemory?: boolean;
  storage?: StorageLike;
}

/**
 * Pick the best available backend: Electron SQLite bridge → Capacitor
 * SQLite plugin → localStorage → memory. Check `store.kind` to see which
 * one you actually got; today that will be localStorage or memory.
 */
export async function createStore(options: CreateStoreOptions = {}): Promise<LibraryStore> {
  const now = options.now ?? Date.now;
  if (options.forceMemory) return new MemoryStore();
  if (!options.skipSqlite) {
    const electron = await tryCreateElectronSqliteStore(now).catch(() => null);
    if (electron) return electron;
    const capacitor = await tryCreateCapacitorSqliteStore(now).catch(() => null);
    if (capacitor) return capacitor;
  }
  const local = options.storage ?? resolveLocalStorage();
  if (local) return new LocalStorageStore(local);
  return new MemoryStore();
}
