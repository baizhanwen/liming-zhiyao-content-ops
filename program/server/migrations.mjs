import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { transaction } from "./sqlite.mjs";

export const digest = data => createHash("sha256").update(data).digest("hex");

export function readMigrations(directory) {
  const files = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
  if (!files.length) throw new Error("No SQL migrations found");
  // The repository has multiple files with the same numeric prefix.
  return files.map(name => {
    const sql = readFileSync(path.join(directory, name), "utf8").replaceAll("\r\n", "\n");
    return { name, sql, checksum: digest(sql) };
  });
}

function schemaHash(sqlite) {
  const rows = sqlite.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name`).all();
  return digest(JSON.stringify(rows));
}

function validateHistory(sqlite, migrations) {
  const applied = sqlite.prepare("SELECT name, checksum, schema_hash FROM server_migrations ORDER BY position").all();
  for (const [i, row] of applied.entries()) {
    const expected = migrations[i];
    if (expected?.name !== row.name || expected.checksum !== row.checksum) {
      throw new Error(`Migration history mismatch at ${row.name}. Restore the matching release and database.`);
    }
  }
  if (applied.length && applied.at(-1).schema_hash !== schemaHash(sqlite)) {
    throw new Error("SQLite schema has changed outside the migration runner");
  }
  return applied;
}

export function databaseStatus(sqlite, migrations) {
  const applied = validateHistory(sqlite, migrations);
  if (applied.length !== migrations.length) throw new Error("Pending SQL migrations. Run npm run db:server:migrate.");
  return { count: applied.length, version: applied.at(-1).name.replace(/\.sql$/, "") };
}

export function migrate(sqlite, migrations, { initialize = false } = {}) {
  return transaction(sqlite, () => {
    if (initialize) {
      if (sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
        throw new Error("Refusing to initialize a non-empty database");
      }
      sqlite.exec(`CREATE TABLE server_migrations (
        position INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL,
        schema_hash TEXT NOT NULL, applied_at TEXT NOT NULL
      )`);
    }
    const applied = validateHistory(sqlite, migrations);
    if (!initialize && !applied.length) throw new Error("Server database has not been initialized");
    const record = sqlite.prepare(`INSERT INTO server_migrations(position,name,checksum,schema_hash,applied_at)
      VALUES(?,?,?,?,?)`);
    for (let i = applied.length; i < migrations.length; i++) {
      const migration = migrations[i];
      sqlite.exec(migration.sql);
      record.run(i + 1, migration.name, migration.checksum, schemaHash(sqlite), new Date().toISOString());
    }
    if (sqlite.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key check failed");
    return { ...databaseStatus(sqlite, migrations), added: migrations.length - applied.length };
  });
}
