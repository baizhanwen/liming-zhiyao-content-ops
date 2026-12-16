import { DatabaseSync } from "node:sqlite";

// Single-process server. A batch executes without an await between statements:
// audits, quota checks and changes() must all see the same connection.
export function transaction(sqlite, work) {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    if (sqlite.isTransaction !== false) sqlite.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(filename) {
  const sqlite = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
  try {
    if (typeof sqlite.prepare("SELECT 1").columns !== "function") {
      throw new Error("SQLite column metadata is unavailable. Use Node.js 24 for the self-hosted server.");
    }
    sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

function parameter(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "boolean") return Number(value);
  if (value === undefined) throw new TypeError("Undefined SQLite parameter");
  return value;
}

// Compatibility with the subset used by the existing API routes. Keep bind()
// immutable and prepare lazily, so a bad statement also rolls back earlier writes.
export function databaseAdapter(sqlite) {
  const operations = new WeakMap();
  const changes = sqlite.prepare("SELECT changes() AS n");
  function prepare(sql, args = []) {
    function execute() {
      const stmt = sqlite.prepare(sql);
      try {
        if (!stmt.columns().length) {
          const result = stmt.run(...args);
          return { success: true, results: [], meta: { changes: Number(result.changes) } };
        }
        const results = stmt.all(...args).map(row => ({ ...row }));
        const count = /^\s*(?:SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) ? 0 : Number(changes.get().n);
        return { success: true, results, meta: { changes: count } };
      } finally { stmt.close?.(); }
    }
    const query = {
      bind: (...values) => prepare(sql, values.map(parameter)),
      async first(column) {
        const stmt = sqlite.prepare(sql);
        try {
          const row = stmt.get(...args);
          if (!row) return null;
          if (column === undefined) return { ...row };
          if (!Object.hasOwn(row, column)) throw new Error("Unknown result column");
          return row[column];
        } finally { stmt.close?.(); }
      },
      async all() { return execute(); },
      async run() { return execute(); },
    };
    operations.set(query, execute);
    return query;
  }
  return {
    prepare,
    async batch(queries) {
      return transaction(sqlite, () => queries.map(query => {
        const execute = operations.get(query);
        if (!execute) throw new Error("Batch contains a statement from a different database");
        return execute();
      }));
    },
  };
}
