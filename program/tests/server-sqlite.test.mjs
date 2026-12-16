import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { databaseAdapter, openDatabase } from "../server/sqlite.mjs";
import { databaseStatus, digest, migrate, readMigrations } from "../server/migrations.mjs";
import { acquireLock, initialize, openInstallation, pathsFor } from "../server/installation.mjs";
import { root } from "../server/release.mjs";
import { runtimeFixture } from "./helpers/runtime-fixture.mjs";

const migrations = readMigrations(path.join(root, "drizzle"));
function temporary(t) {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(parent, "liming-sqlite-test-"));
  t.after(() => {
    assert.equal(path.dirname(realpathSync(home)), parent);
    assert.match(path.basename(home), /^liming-sqlite-test-[a-zA-Z0-9]+$/);
    rmSync(home, { recursive: true });
  });
  return home;
}

test("SQLite adapter preserves binding, RETURNING, changes(), nulls and atomic batches", async t => {
  const sql = openDatabase(":memory:");
  t.after(() => sql.close());
  const db = databaseAdapter(sql);
  sql.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT UNIQUE); CREATE TABLE audit(name TEXT)");
  const add = db.prepare("INSERT INTO t(name) VALUES (?) RETURNING id, name");
  const a = add.bind("first"), b = add.bind("second");
  assert.deepEqual(await a.first(), { id: 1, name: "first" });
  const [second, written, skipped, noAudit, rows] = await db.batch([
    b, db.prepare("INSERT INTO audit SELECT 'second' WHERE changes()=1"),
    db.prepare("INSERT OR IGNORE INTO t(name) VALUES ('first')"),
    db.prepare("INSERT INTO audit SELECT 'duplicate' WHERE changes()=1"),
    db.prepare("SELECT name FROM audit"),
  ]);
  assert.deepEqual(second.results, [{ id: 2, name: "second" }]);
  assert.deepEqual([second, written, skipped, noAudit, rows].map(row => row.meta.changes), [1, 1, 0, 0, 0]);
  assert.deepEqual(rows.results, [{ name: "second" }]);
  assert.equal(await db.prepare("SELECT name FROM t WHERE id=99").first(), null);
  await assert.rejects(db.batch([add.bind("third"), b]), /UNIQUE/);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM t").first("n"), 2);
  assert.equal((await db.prepare("UPDATE t SET name=? WHERE id=?").bind(null, 2).run()).meta.changes, 1);
  assert.equal(await db.prepare("SELECT name FROM t WHERE id=2").first("name"), null);
});

test("full SQL history applies once, detects drift, and rolls a failed upgrade back", t => {
  const sqlite = openDatabase(":memory:");
  t.after(() => sqlite.close());
  assert.throws(() => databaseStatus(sqlite, migrations));
  assert.equal(migrate(sqlite, migrations, { initialize: true }).added, migrations.length);
  assert.equal(migrate(sqlite, migrations).added, 0);
  assert.throws(() => migrate(sqlite, migrations, { initialize: true }), /non-empty/);
  assert.throws(() => migrate(sqlite, migrations.slice(0, -1)), /history mismatch/);
  const edited = migrations.map((m, i) => i ? m : { ...m, checksum: digest("changed") });
  assert.throws(() => migrate(sqlite, edited), /history mismatch/);
  const next = { name: "9999_example.sql", sql: "CREATE TABLE draft(id INTEGER);", checksum: "test" };
  assert.throws(() => databaseStatus(sqlite, [...migrations, next]), /Pending/);
  assert.throws(() => migrate(sqlite, [...migrations, next, { ...next, name: "9999_failed.sql" }]), /already exists/);
  assert.equal(sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft'").get(), undefined);
  assert.equal(migrate(sqlite, [...migrations, next]).added, 1);
  sqlite.exec("DROP TABLE draft");
  assert.throws(() => databaseStatus(sqlite, [...migrations, next]), /schema has changed/);
});

test("installation is outside the release, single-instance, and bound to its original encryption key", t => {
  assert.throws(() => pathsFor("relative"), /absolute/);
  assert.throws(() => pathsFor(path.join(root, ".wrangler")), /separate/);
  const paths = pathsFor(temporary(t));
  assert.throws(() => openInstallation(paths, migrations), /missing/);
  const unlock = acquireLock(paths);
  try {
    assert.throws(() => acquireLock(paths), /already running/);
    initialize(paths, migrations);
    const config = readFileSync(paths.config, "utf8");
    assert.throws(() => initialize(paths, migrations), /never replaces/);
    assert.equal(readFileSync(paths.config, "utf8"), config);
    const { sqlite } = openInstallation(paths, migrations);
    sqlite.close();
    writeFileSync(paths.config, JSON.stringify({ ...JSON.parse(config), MODEL_SETTINGS_ENCRYPTION_KEY: "0".repeat(64) }));
    assert.throws(() => openInstallation(paths, migrations), /do not match/);
  } finally { unlock(); }
  acquireLock(paths)();
});

test("readiness rejects missing tables and avoids inventing a migration version in local mode", async t => {
  const f = runtimeFixture(t);
  const health = f.load("app/api/health/route.ts");
  assert.equal((await (await health.GET()).json()).databaseMigrationVersion, "unknown");
  f.sqlite.exec("CREATE TABLE d1_migrations(id INTEGER, name TEXT); INSERT INTO d1_migrations VALUES (1,'0064_subtitle_inspections.sql')");
  assert.equal((await (await health.GET()).json()).databaseMigrationVersion, "0064_subtitle_inspections");
  f.sqlite.exec("DROP TABLE subtitle_inspections");
  assert.equal((await health.GET()).status, 503);
});
